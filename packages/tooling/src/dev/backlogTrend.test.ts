import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runBacklogDigest } from './backlogDigest.js';
import { CARD_ARCHIVE_TASKS_DIR, CARD_COMPLETED_DIR, CARD_TASKS_DIR } from './boardPaths.js';
import {
  computeBacklogTrend,
  diffSnapshots,
  formatSignedDelta,
  renderTrendSection,
  shiftCalendarDate,
  type BacklogTrend,
  type OpenPoint,
  type TaskSnapshot,
  type WeekDelta,
  type WeekTrend,
} from './backlogTrend.js';
import { loadTrackerTasks } from './trackerTasks.js';

const MS_PER_DAY = 86_400_000;

function taskMarkdown(spec: {
  id: string;
  title?: string;
  status?: string;
  createdDate?: string;
  body?: string;
}): string {
  const title = spec.title ?? `Task ${spec.id}`;
  const status = spec.status ?? 'To Do';
  const createdDate = spec.createdDate ?? '2026-11-01';
  return [
    '---',
    `id: ${spec.id}`,
    `title: '${title}'`,
    `status: ${status}`,
    `created_date: '${createdDate} 12:00'`,
    'labels:',
    "  - 'area:tooling'",
    "  - 'size:S'",
    "  - 'state:ready'",
    'priority: medium',
    '---',
    '',
    spec.body ?? 'Task body.',
    '',
  ].join('\n');
}

describe('formatSignedDelta', () => {
  it('formats positive, negative, and zero deltas with explicit signs', () => {
    expect(formatSignedDelta(5)).toBe('+5');
    expect(formatSignedDelta(-3)).toBe('-3');
    expect(formatSignedDelta(0)).toBe('0');
    expect(formatSignedDelta(-0)).toBe('0');
  });
});

describe('shiftCalendarDate', () => {
  it('shifts valid calendar dates across month, year, and leap-day boundaries', () => {
    expect(shiftCalendarDate('2026-12-19', -7)).toBe('2026-12-12');
    expect(shiftCalendarDate('2026-12-19', -28)).toBe('2026-11-21');
    expect(shiftCalendarDate('2026-01-03', -7)).toBe('2025-12-27');
    expect(shiftCalendarDate('2028-03-01', -1)).toBe('2028-02-29');
    expect(shiftCalendarDate('2026-12-19', 0)).toBe('2026-12-19');
  });

  it('returns null for invalid or rollover calendar dates', () => {
    expect(shiftCalendarDate('not-a-date', -7)).toBeNull();
    expect(shiftCalendarDate('2026-02-29', -7)).toBeNull();
    expect(shiftCalendarDate('2026-13-01', -7)).toBeNull();
  });
});

describe('diffSnapshots', () => {
  it('counts filed, closed, closed-same-week, and reopened with exact net conservation', () => {
    const prev: TaskSnapshot = {
      openIds: new Set(['TASK-1', 'TASK-2']),
      allIds: new Set(['TASK-1', 'TASK-2', 'TASK-3']),
    };
    const curr: TaskSnapshot = {
      // TASK-1 stayed open; TASK-2 closed; TASK-3 reopened; TASK-4 filed+open; TASK-5 filed+closed
      openIds: new Set(['TASK-1', 'TASK-3', 'TASK-4']),
      allIds: new Set(['TASK-1', 'TASK-2', 'TASK-3', 'TASK-4', 'TASK-5']),
    };

    const delta: WeekDelta = diffSnapshots(prev, curr);
    expect(delta).toEqual({ filed: 2, closed: 2, reopened: 1, net: 1 });
    expect(delta.net).toBe(delta.filed - delta.closed + delta.reopened);
  });

  it('treats a deleted previously-open task as closed', () => {
    const prev: TaskSnapshot = {
      openIds: new Set(['TASK-1', 'TASK-2']),
      allIds: new Set(['TASK-1', 'TASK-2']),
    };
    const curr: TaskSnapshot = {
      openIds: new Set(['TASK-1']),
      allIds: new Set(['TASK-1']),
    };

    const delta = diffSnapshots(prev, curr);
    expect(delta).toEqual({ filed: 0, closed: 1, reopened: 0, net: -1 });
    expect(delta.net).toBe(delta.filed - delta.closed + delta.reopened);
  });
});

describe('renderTrendSection', () => {
  it('renders fallback notice for non-git repos and repos with no history', () => {
    expect(renderTrendSection({ available: false, reason: 'not-a-git-repo' })).toEqual([
      '## Trend (last 28 days — open tasks & weekly filed vs closed)',
      '- (git history unavailable)',
      '',
    ]);
    expect(renderTrendSection({ available: false, reason: 'no-history' })).toEqual([
      '## Trend (last 28 days — open tasks & weekly filed vs closed)',
      '- (no git history before 7 days ago)',
      '',
    ]);
  });

  it('renders open points, n/a gaps, and weekly lines with reopened shown only when positive', () => {
    const seven: OpenPoint = { daysAgo: 7, date: '2026-12-12', openCount: 10, delta: -2 };
    const weeks: WeekTrend[] = [
      {
        startDate: '2026-12-12',
        endDate: '2026-12-19',
        filed: 3,
        closed: 5,
        reopened: 0,
        net: -2,
      },
      {
        startDate: '2026-12-05',
        endDate: '2026-12-12',
        filed: 1,
        closed: 2,
        reopened: 1,
        net: 0,
      },
    ];
    const trend: BacklogTrend = {
      available: true,
      nowOpen: 8,
      sevenDaysAgo: seven,
      twentyEightDaysAgo: null,
      weeks,
    };

    expect(renderTrendSection(trend)).toEqual([
      '## Trend (last 28 days — open tasks & weekly filed vs closed)',
      '- Open: 8 now · 10 7d ago (-2) · 28d ago n/a',
      '- Weekly (newest first):',
      '  - 2026-12-12..2026-12-19: +3 filed, -5 closed (net -2)',
      '  - 2026-12-05..2026-12-12: +1 filed, -2 closed, +1 reopened (net 0)',
      '',
    ]);
  });

  it('omits weekly list when weeks is empty', () => {
    const trend: BacklogTrend = {
      available: true,
      nowOpen: 5,
      sevenDaysAgo: null,
      twentyEightDaysAgo: null,
      weeks: [],
    };
    expect(renderTrendSection(trend)).toEqual([
      '## Trend (last 28 days — open tasks & weekly filed vs closed)',
      '- Open: 5 now · 7d ago n/a · 28d ago n/a',
      '',
    ]);
  });
});

describe('computeBacklogTrend & runBacklogDigest (real git fixture repos)', () => {
  const tempDirs: string[] = [];
  const NOW = new Date(2026, 11, 19, 12, 0, 0);

  function makeTempDir(prefix = 'backlog-trend-'): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  function git(cwd: string, args: string[], daysAgo?: number): void {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test Committer',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    };
    if (daysAgo !== undefined) {
      const epochSec = Math.floor((NOW.getTime() - daysAgo * MS_PER_DAY) / 1000);
      const stamp = `@${epochSec} +0000`;
      env.GIT_AUTHOR_DATE = stamp;
      env.GIT_COMMITTER_DATE = stamp;
    }
    execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], {
      cwd,
      env,
      stdio: 'ignore',
    });
  }

  function initRepo(dir: string): void {
    git(dir, ['init', '-b', 'main']);
    mkdirSync(join(dir, CARD_TASKS_DIR), { recursive: true });
    mkdirSync(join(dir, CARD_ARCHIVE_TASKS_DIR), { recursive: true });
  }

  function writeTask(dir: string, relPath: string, content: string): void {
    writeFileSync(join(dir, relPath), content, 'utf-8');
  }

  function commitAll(dir: string, message: string, daysAgo: number): void {
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-m', message], daysAgo);
  }

  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = undefined;
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir !== undefined) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it.each(['tracker', 'backlog'])(
    'reads history from %s/, counting its archived cards as not open',
    store => {
      const dir = makeTempDir();
      git(dir, ['init', '-b', 'main']);
      mkdirSync(join(dir, `${store}/tasks`), { recursive: true });
      mkdirSync(join(dir, `${store}/archive/tasks`), { recursive: true });
      writeTask(dir, `${store}/tasks/task-1 - live.md`, taskMarkdown({ id: 'TASK-1' }));
      writeTask(dir, `${store}/archive/tasks/task-2 - old.md`, taskMarkdown({ id: 'TASK-2' }));
      commitAll(dir, 'base commit', 10);

      const trend = computeBacklogTrend(dir, [], NOW);
      expect(trend.available && trend.sevenDaysAgo?.openCount).toBe(1);
    }
  );

  it('counts a non-Done card under completed/ in history as closed, not open', () => {
    // Status alone does not explain the exclusion: a stale-status card under
    // completed/ still parses as open, so only the closed-path-prefix check
    // keeps it out of the historical open count.
    const dir = makeTempDir();
    git(dir, ['init', '-b', 'main']);
    mkdirSync(join(dir, CARD_TASKS_DIR), { recursive: true });
    mkdirSync(join(dir, CARD_COMPLETED_DIR), { recursive: true });
    writeTask(dir, `${CARD_TASKS_DIR}/task-1 - live.md`, taskMarkdown({ id: 'TASK-1' }));
    writeTask(
      dir,
      `${CARD_COMPLETED_DIR}/task-4 - status-stale.md`,
      taskMarkdown({ id: 'TASK-4', status: 'To Do' })
    );
    commitAll(dir, 'base commit', 10);

    const trend = computeBacklogTrend(dir, [], NOW);
    expect(trend.available && trend.sevenDaysAgo?.openCount).toBe(1);
  });

  it('returns not-a-git-repo for a plain non-git directory', () => {
    const dir = makeTempDir();
    expect(computeBacklogTrend(dir, [], NOW)).toEqual({
      available: false,
      reason: 'not-a-git-repo',
    });
  });

  it('returns no-history for a young git repo whose oldest commit is less than 7 days ago', () => {
    const dir = makeTempDir();
    initRepo(dir);
    writeTask(dir, `${CARD_TASKS_DIR}/task-1 - young.md`, taskMarkdown({ id: 'TASK-1' }));
    commitAll(dir, 'initial commit', 3);

    const { tasks } = loadTrackerTasks(dir);
    expect(computeBacklogTrend(dir, tasks, NOW)).toEqual({
      available: false,
      reason: 'no-history',
    });
  });

  it('returns git-error (not not-a-git-repo) when the dir is a git repo but history plumbing fails, and the digest prints its own notice', async () => {
    const dir = makeTempDir();
    initRepo(dir);
    writeTask(dir, `${CARD_TASKS_DIR}/task-1 - base.md`, taskMarkdown({ id: 'TASK-1' }));
    commitAll(dir, 'base commit', 10);

    // A PATH-stub `git` that passes every subcommand through except
    // `cat-file --batch`, so the working tree stays a real git repo while the
    // blob fetch fails.
    const stubBin = makeTempDir('backlog-trend-stub-bin-');
    // `which` is POSIX-only; fine for CI (Linux runners) today.
    const realGit = execFileSync('which', ['git'], { encoding: 'utf-8' }).trim();
    const stubScript = [
      '#!/bin/sh',
      'if [ "$1" = "cat-file" ]; then',
      '  exit 1',
      'fi',
      `exec '${realGit}' "$@"`,
      '',
    ].join('\n');
    writeFileSync(join(stubBin, 'git'), stubScript, { mode: 0o755 });

    vi.stubEnv('PATH', `${stubBin}:${process.env.PATH ?? ''}`);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(computeBacklogTrend(dir, [], NOW)).toEqual({
        available: false,
        reason: 'git-error',
      });

      await runBacklogDigest({ rootDir: dir, now: NOW });
      const out = logSpy.mock.calls.flat().join('\n');
      expect(out).toContain('## Trend (last 28 days — open tasks & weekly filed vs closed)');
      expect(out).toContain('- (git history read failed — trend skipped; retry may succeed)');
    } finally {
      vi.unstubAllEnvs();
    }
    expect(process.exitCode).toBeUndefined();
  });

  it('skips one unreadable closed-card file instead of aborting the trend, keeping the readable ids', () => {
    const dir = makeTempDir();
    initRepo(dir);
    mkdirSync(join(dir, CARD_COMPLETED_DIR), { recursive: true });
    writeTask(dir, `${CARD_TASKS_DIR}/task-1 - live.md`, taskMarkdown({ id: 'TASK-1' }));
    writeTask(
      dir,
      `${CARD_ARCHIVE_TASKS_DIR}/task-3 - readable-done.md`,
      taskMarkdown({ id: 'TASK-3', status: 'Done' })
    );
    commitAll(dir, 'base commit', 10);

    // readFileSync throws EISDIR on a directory, standing in for a
    // closed-card file that vanished or became unreadable mid-scan.
    mkdirSync(join(dir, CARD_ARCHIVE_TASKS_DIR, 'task-9 - unreadable.md'));

    const { tasks } = loadTrackerTasks(dir);
    const trend = computeBacklogTrend(dir, tasks, NOW);
    expect(trend).toEqual({
      available: true,
      nowOpen: 1,
      sevenDaysAgo: { daysAgo: 7, date: '2026-12-12', openCount: 1, delta: 0 },
      twentyEightDaysAgo: null,
      weeks: [
        {
          startDate: '2026-12-12',
          endDate: '2026-12-19',
          filed: 0,
          closed: 0,
          reopened: 0,
          net: 0,
        },
      ],
    });
  });

  it('handles partial history (10 days old): 7d available, 28d n/a, 1 weekly row', () => {
    const dir = makeTempDir();
    initRepo(dir);
    writeTask(dir, `${CARD_TASKS_DIR}/task-1 - base.md`, taskMarkdown({ id: 'TASK-1' }));
    commitAll(dir, 'base commit', 10);

    writeTask(dir, `${CARD_TASKS_DIR}/task-2 - recent.md`, taskMarkdown({ id: 'TASK-2' }));
    commitAll(dir, 'add task 2', 2);

    const { tasks } = loadTrackerTasks(dir);
    const trend = computeBacklogTrend(dir, tasks, NOW);
    expect(trend).toEqual({
      available: true,
      nowOpen: 2,
      sevenDaysAgo: { daysAgo: 7, date: '2026-12-12', openCount: 1, delta: 1 },
      twentyEightDaysAgo: null,
      weeks: [
        {
          startDate: '2026-12-12',
          endDate: '2026-12-19',
          filed: 1,
          closed: 0,
          reopened: 0,
          net: 1,
        },
      ],
    });

    const rendered = renderTrendSection(trend).join('\n');
    expect(rendered).toContain('- Open: 2 now · 1 7d ago (+1) · 28d ago n/a');
    expect(rendered).toContain('  - 2026-12-12..2026-12-19: +1 filed, -0 closed (net +1)');
  });

  it('counts a task transitioned from To Do to Merged as closed in the weekly trend', () => {
    const dir = makeTempDir();
    initRepo(dir);
    writeTask(dir, `${CARD_TASKS_DIR}/task-1 - parent.md`, taskMarkdown({ id: 'TASK-1' }));
    writeTask(dir, `${CARD_TASKS_DIR}/task-2 - child.md`, taskMarkdown({ id: 'TASK-2' }));
    commitAll(dir, 'base commit', 10);

    writeTask(
      dir,
      `${CARD_TASKS_DIR}/task-2 - child.md`,
      taskMarkdown({ id: 'TASK-2', status: 'Merged' })
    );
    commitAll(dir, 'merge child into parent', 2);

    const { tasks } = loadTrackerTasks(dir);
    const trend = computeBacklogTrend(dir, tasks, NOW);
    expect(trend).toEqual({
      available: true,
      nowOpen: 1,
      sevenDaysAgo: { daysAgo: 7, date: '2026-12-12', openCount: 2, delta: -1 },
      twentyEightDaysAgo: null,
      weeks: [
        {
          startDate: '2026-12-12',
          endDate: '2026-12-19',
          filed: 0,
          closed: 1,
          reopened: 0,
          net: -1,
        },
      ],
    });
    if (trend.available) {
      const [week] = trend.weeks;
      expect(week.net).toBe(week.filed - week.closed + week.reopened);
    }
  });

  it('sees completed/ cards: in all-ids snapshots, never open, and reachable through the history pathspecs', () => {
    // The 2.x migration moves archived Done cards into `completed/`, so a
    // snapshot that missed that directory would both lose the id (no allIds
    // entry) and miscount the weekly flow. TASK-3 is committed straight into
    // completed/ at the BASE commit, so it is visible in the 7d-ago history
    // snapshot only if the history pathspecs cover `completed/`; TASK-2 is
    // filed straight into completed/ in the newest week, so it reaches the
    // NOW snapshot's allIds (filed) without ever joining openIds (Done), and
    // the two together give the week its +1 filed / -1 closed shape.
    const dir = makeTempDir();
    initRepo(dir);
    mkdirSync(join(dir, CARD_COMPLETED_DIR), { recursive: true });
    writeTask(dir, `${CARD_TASKS_DIR}/task-1 - live.md`, taskMarkdown({ id: 'TASK-1' }));
    writeTask(
      dir,
      `${CARD_COMPLETED_DIR}/task-3 - done-at-base.md`,
      taskMarkdown({ id: 'TASK-3', status: 'Done' })
    );
    commitAll(dir, 'base commit', 10);

    writeTask(
      dir,
      `${CARD_COMPLETED_DIR}/task-2 - completed-now.md`,
      taskMarkdown({ id: 'TASK-2', status: 'Done' })
    );
    commitAll(dir, 'file task 2 straight into completed', 3);

    const { tasks } = loadTrackerTasks(dir);
    const trend = computeBacklogTrend(dir, tasks, NOW);
    expect(trend).toEqual({
      available: true,
      nowOpen: 1,
      sevenDaysAgo: { daysAgo: 7, date: '2026-12-12', openCount: 1, delta: 0 },
      twentyEightDaysAgo: null,
      weeks: [
        {
          startDate: '2026-12-12',
          endDate: '2026-12-19',
          filed: 1,
          closed: 1,
          reopened: 0,
          net: 0,
        },
      ],
    });
    if (trend.available) {
      const [week] = trend.weeks;
      expect(week.net).toBe(week.filed - week.closed + week.reopened);
    }
  });

  it('computes 4-week history across filed, closed (Done/Ruled Out/archived), same-week close, rename, reopen, non-ASCII filenames, UTF-8 bodies, and runBacklogDigest', async () => {
    const dir = makeTempDir();
    initRepo(dir);

    // 30d ago (baseline visible at 28d ago):
    // Open: TASK-1 (non-ASCII filename + UTF-8 body), TASK-2, TASK-3, TASK-4 (4 open)
    // Closed: TASK-5 (Done)
    const nonAsciiPath = `${CARD_TASKS_DIR}/task-1 — em-dash & ellipsis….md`;
    writeTask(
      dir,
      nonAsciiPath,
      taskMarkdown({
        id: 'TASK-1',
        title: 'Unicode — task…',
        body: 'Notes with em-dash —, ellipsis …, emoji 🚀, and CJK 日本語.',
      })
    );
    writeTask(dir, `${CARD_TASKS_DIR}/task-2 - close-done.md`, taskMarkdown({ id: 'TASK-2' }));
    writeTask(dir, `${CARD_TASKS_DIR}/task-3 - close-ruled-out.md`, taskMarkdown({ id: 'TASK-3' }));
    writeTask(dir, `${CARD_TASKS_DIR}/task-4 - archive-me.md`, taskMarkdown({ id: 'TASK-4' }));
    writeTask(
      dir,
      `${CARD_TASKS_DIR}/task-5 - reopen-me.md`,
      taskMarkdown({ id: 'TASK-5', status: 'Done' })
    );
    commitAll(dir, 'baseline 30d ago', 30);

    // 24d ago (in 28d..21d window):
    // - File TASK-6 (open)
    // - Close TASK-2 as Done
    // - Close TASK-3 as Ruled Out
    // Snapshot at 21d ago: open = {TASK-1, TASK-4, TASK-6} (3 open)
    // Delta: filed 1, closed 2, reopened 0, net -1
    writeTask(dir, `${CARD_TASKS_DIR}/task-6 - rename-me.md`, taskMarkdown({ id: 'TASK-6' }));
    writeTask(
      dir,
      `${CARD_TASKS_DIR}/task-2 - close-done.md`,
      taskMarkdown({ id: 'TASK-2', status: 'Done' })
    );
    writeTask(
      dir,
      `${CARD_TASKS_DIR}/task-3 - close-ruled-out.md`,
      taskMarkdown({ id: 'TASK-3', status: 'Ruled Out' })
    );
    commitAll(dir, 'week 4 changes', 24);

    // 17d ago (in 21d..14d window):
    // - Archive TASK-4 (move to the archive as Done)
    // - Rename TASK-6 file (same frontmatter id: TASK-6) -> must NOT count as filed/closed
    // Snapshot at 14d ago: open = {TASK-1, TASK-6} (2 open)
    // Delta: filed 0, closed 1, reopened 0, net -1
    rmSync(join(dir, `${CARD_TASKS_DIR}/task-4 - archive-me.md`));
    writeTask(
      dir,
      `${CARD_ARCHIVE_TASKS_DIR}/task-4 - archive-me.md`,
      taskMarkdown({ id: 'TASK-4', status: 'Done' })
    );
    renameSync(
      join(dir, `${CARD_TASKS_DIR}/task-6 - rename-me.md`),
      join(dir, `${CARD_TASKS_DIR}/task-6 - renamed-title.md`)
    );
    commitAll(dir, 'week 3 changes', 17);

    // 10d ago (in 14d..7d window):
    // - File TASK-7 as Done (filed + closed same week)
    // - File TASK-8 directly into archive (filed + closed same week via archive)
    // - Reopen TASK-5 (Done -> To Do)
    // Snapshot at 7d ago: open = {TASK-1, TASK-5, TASK-6} (3 open)
    // Delta: filed 2, closed 2, reopened 1, net +1
    writeTask(
      dir,
      `${CARD_TASKS_DIR}/task-7 - same-week-done.md`,
      taskMarkdown({ id: 'TASK-7', status: 'Done' })
    );
    writeTask(
      dir,
      `${CARD_ARCHIVE_TASKS_DIR}/task-8 - same-week-archive.md`,
      taskMarkdown({ id: 'TASK-8', status: 'Done' })
    );
    writeTask(
      dir,
      `${CARD_TASKS_DIR}/task-5 - reopen-me.md`,
      taskMarkdown({ id: 'TASK-5', status: 'To Do' })
    );
    commitAll(dir, 'week 2 changes', 10);

    // 3d ago (in 7d..now window):
    // - File TASK-9 as Deferred (open, with past after: trigger for end-to-end digest test)
    // - Archive TASK-6 on disk (moved to the archive)
    // - File TASK-10 straight into on-disk archive (verifies buildNowSnapshot reads archive)
    // Now snapshot: open = {TASK-1, TASK-5, TASK-9} (3 open)
    // Delta: filed 2 (TASK-9, TASK-10), closed 2 (TASK-6 archived, TASK-10 archived same week), reopened 0, net 0
    writeTask(
      dir,
      `${CARD_TASKS_DIR}/task-9 - deferred-open.md`,
      taskMarkdown({
        id: 'TASK-9',
        status: 'Deferred',
        body: 'Promote when: after:2026-12-15.',
      })
    );
    rmSync(join(dir, `${CARD_TASKS_DIR}/task-6 - renamed-title.md`));
    writeTask(
      dir,
      `${CARD_ARCHIVE_TASKS_DIR}/task-6 - renamed-title.md`,
      taskMarkdown({ id: 'TASK-6', status: 'Done' })
    );
    writeTask(
      dir,
      `${CARD_ARCHIVE_TASKS_DIR}/task-10 - archived-now.md`,
      taskMarkdown({ id: 'TASK-10', status: 'Done' })
    );
    commitAll(dir, 'week 1 changes', 3);

    const { tasks } = loadTrackerTasks(dir);
    const trend = computeBacklogTrend(dir, tasks, NOW);

    expect(trend).toEqual({
      available: true,
      nowOpen: 3,
      sevenDaysAgo: { daysAgo: 7, date: '2026-12-12', openCount: 3, delta: 0 },
      twentyEightDaysAgo: { daysAgo: 28, date: '2026-11-21', openCount: 4, delta: -1 },
      weeks: [
        {
          startDate: '2026-12-12',
          endDate: '2026-12-19',
          filed: 2,
          closed: 2,
          reopened: 0,
          net: 0,
        },
        {
          startDate: '2026-12-05',
          endDate: '2026-12-12',
          filed: 2,
          closed: 2,
          reopened: 1,
          net: 1,
        },
        {
          startDate: '2026-11-28',
          endDate: '2026-12-05',
          filed: 0,
          closed: 1,
          reopened: 0,
          net: -1,
        },
        {
          startDate: '2026-11-21',
          endDate: '2026-11-28',
          filed: 1,
          closed: 2,
          reopened: 0,
          net: -1,
        },
      ],
    });

    if (trend.available) {
      for (const week of trend.weeks) {
        expect(week.net).toBe(week.filed - week.closed + week.reopened);
      }
    }

    // End-to-end runBacklogDigest over the real fixture git repo
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    await runBacklogDigest({ rootDir: dir, now: NOW });

    const out = logSpy.mock.calls.flat().join('\n');
    const headerIdx = out.indexOf('# Backlog briefing');
    const trendIdx = out.indexOf('## Trend (last 28 days — open tasks & weekly filed vs closed)');
    const firedIdx = out.indexOf('## Fired triggers');
    const byAreaIdx = out.indexOf('## By area');
    expect(headerIdx).toBe(0);
    expect(trendIdx).toBeGreaterThan(headerIdx);
    expect(firedIdx).toBeGreaterThan(trendIdx);
    expect(byAreaIdx).toBeGreaterThan(firedIdx);
    expect(out).toContain('- Open: 3 now · 3 7d ago (0) · 4 28d ago (-1)');
    expect(out).toContain('  - 2026-12-12..2026-12-19: +2 filed, -2 closed (net 0)');
    expect(out).toContain('  - 2026-12-05..2026-12-12: +2 filed, -2 closed, +1 reopened (net +1)');
    expect(out).toContain('  - 2026-11-28..2026-12-05: +0 filed, -1 closed (net -1)');
    expect(out).toContain('  - 2026-11-21..2026-11-28: +1 filed, -2 closed (net -1)');
    expect(process.exitCode).toBeUndefined();
  });
});
