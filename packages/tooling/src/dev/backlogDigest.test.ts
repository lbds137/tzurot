import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { countByArea, newestTasks, oldestTasks, runBacklogDigest } from './backlogDigest.js';
import type { TrackerTask } from './trackerTasks.js';
import { CARD_TASKS_DIR } from './boardPaths.js';

vi.mock('node:fs', () => ({
  existsSync: vi.fn(),
  readFileSync: vi.fn(),
  readdirSync: vi.fn(),
}));

function task(
  id: string,
  createdDate: string,
  labels: string[] = [],
  status = 'To Do'
): TrackerTask {
  return {
    id,
    title: `Task ${id}`,
    status,
    createdDate,
    createdAt: `${createdDate} 00:00`,
    labels,
    priority: 'medium',
    body: '',
    file: `tracker/tasks/${id}.md`,
  };
}

describe('countByArea', () => {
  it('counts per area label, sorted by count then name, and tallies unlabeled', () => {
    const tasks = [
      task('TASK-1', '2026-01-01', ['area:db']),
      task('TASK-2', '2026-01-02', ['area:db', 'area:redis']),
      task('TASK-3', '2026-01-03', ['area:redis']),
      task('TASK-4', '2026-01-04', ['priority:high']),
    ];
    expect(countByArea(tasks)).toEqual({
      areas: [
        ['db', 2],
        ['redis', 2],
      ],
      unlabeled: 1,
    });
  });
});

describe('oldestTasks / newestTasks', () => {
  const tasks = [
    task('TASK-2', '2026-03-01'),
    task('TASK-1', '2026-01-01'),
    task('TASK-3', '2026-02-01'),
  ];

  it('oldestTasks sorts ascending by filing date', () => {
    expect(oldestTasks(tasks, 2).map(t => t.id)).toEqual(['TASK-1', 'TASK-3']);
  });

  it('newestTasks sorts descending by filing date', () => {
    expect(newestTasks(tasks, 2).map(t => t.id)).toEqual(['TASK-2', 'TASK-3']);
  });
});

describe('runBacklogDigest', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.resetAllMocks();
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function fileFor(t: {
    id: string;
    date: string;
    labels?: string[];
    status?: string;
    body?: string;
  }): [string, string] {
    const labelLines =
      t.labels === undefined || t.labels.length === 0
        ? ['labels: []']
        : ['labels:', ...t.labels.map(l => `  - '${l}'`)];
    return [
      `${t.id.toLowerCase()}.md`,
      [
        '---',
        `id: ${t.id}`,
        `title: 'Task ${t.id}'`,
        `status: ${t.status ?? 'To Do'}`,
        `created_date: '${t.date} 00:00'`,
        ...labelLines,
        '---',
        '',
        t.body ?? 'Body.',
      ].join('\n'),
    ];
  }

  function mockStore(specs: Parameters<typeof fileFor>[0][], queueMd?: string): void {
    const byName = new Map(specs.map(fileFor));
    vi.mocked(existsSync).mockImplementation(path => {
      if (String(path).endsWith('planning/cold/queue.md')) {
        return queueMd !== undefined;
      }
      return true;
    });
    vi.mocked(readdirSync).mockReturnValue([...byName.keys()] as unknown as ReturnType<
      typeof readdirSync
    >);
    vi.mocked(readFileSync).mockImplementation(path => {
      if (String(path).endsWith('planning/cold/queue.md')) {
        return queueMd ?? '';
      }
      const name = String(path).split('/').at(-1) as string;
      return byName.get(name) ?? '';
    });
  }

  it('prints the open count, area counts, oldest and newest surfaces', async () => {
    mockStore([
      { id: 'TASK-1', date: '2026-01-01', labels: ['area:db'] },
      { id: 'TASK-2', date: '2026-06-01' },
      { id: 'TASK-3', date: '2026-03-01', labels: ['area:db'], status: 'In Progress' },
    ]);

    await runBacklogDigest({ rootDir: '/repo' });

    const out = logSpy.mock.calls.flat().join('\n');
    expect(out).toContain('3 open tasks (1 in progress)');
    expect(out).toContain('multi-area tasks count once per area');
    expect(out).toContain('- db: 2');
    expect(out).toContain('- (no area label yet): 1');
    // Oldest surface leads with the oldest filing date
    expect(out).toContain('- 2026-01-01  TASK-1');
    expect(out).toContain('Newest 10 filed');
  });

  it('excludes Done tasks from every surface', async () => {
    mockStore([
      { id: 'TASK-1', date: '2026-01-01' },
      { id: 'TASK-2', date: '2026-02-01', status: 'Done' },
    ]);

    await runBacklogDigest({ rootDir: '/repo' });

    const out = logSpy.mock.calls.flat().join('\n');
    expect(out).toContain('1 open tasks');
    expect(out).not.toContain('TASK-2');
  });

  it('excludes Merged tasks from open count, By area, Owner queue, Oldest 20, and Newest 10', async () => {
    mockStore([
      { id: 'TASK-1', date: '2026-01-01', labels: ['area:db'] },
      {
        id: 'TASK-2',
        date: '2026-02-01',
        labels: ['area:db', 'state:owner'],
        status: 'Merged',
      },
    ]);

    await runBacklogDigest({ rootDir: '/repo' });

    const out = logSpy.mock.calls.flat().join('\n');
    expect(out).toContain('1 open tasks');
    expect(out).toContain('- db: 1');
    const ownerSection = out.slice(out.indexOf('## Owner queue'), out.indexOf('## Half-finished'));
    expect(ownerSection).toContain('- (empty)');
    expect(out).not.toContain('TASK-2');
  });

  it('counts a Deferred task in the header and excludes it from the itemized surfaces', async () => {
    mockStore([
      { id: 'TASK-1', date: '2026-01-01', labels: ['area:db'] },
      { id: 'TASK-2', date: '2026-02-01', labels: ['area:db'], status: 'Deferred' },
    ]);

    await runBacklogDigest({ rootDir: '/repo' });

    const out = logSpy.mock.calls.flat().join('\n');
    expect(out).toContain('2 open tasks (1 deferred)');
    // By-area counts only the startable task, even though both carry the label
    expect(out).toContain('- db: 1');
    expect(out).toContain('- 2026-01-01  TASK-1');
    expect(out).not.toContain('TASK-2');
  });

  it('pairs the in-progress and deferred counts in the header when both are present', async () => {
    mockStore([
      { id: 'TASK-1', date: '2026-01-01', status: 'In Progress' },
      { id: 'TASK-2', date: '2026-02-01', status: 'Deferred' },
    ]);

    await runBacklogDigest({ rootDir: '/repo' });

    const out = logSpy.mock.calls.flat().join('\n');
    expect(out).toContain('2 open tasks (1 in progress, 1 deferred)');
  });

  it('surfaces store problems without failing (the lint owns gating)', async () => {
    vi.mocked(existsSync).mockReturnValue(false);
    process.exitCode = undefined;

    await runBacklogDigest({ rootDir: '/repo' });

    const out = logSpy.mock.calls.flat().join('\n');
    expect(out).toContain(`${CARD_TASKS_DIR}/ not found`);
    expect(process.exitCode).toBeUndefined();
  });

  it('renders the Owner queue section between By area and Oldest 20', async () => {
    mockStore([
      { id: 'TASK-1', date: '2026-01-01', labels: ['area:db', 'state:owner'] },
      { id: 'TASK-2', date: '2026-02-01' },
    ]);
    vi.mocked(readFileSync).mockImplementation(path => {
      const name = String(path).split('/').at(-1) as string;
      if (name === 'task-1.md') {
        return [
          '---',
          'id: TASK-1',
          "title: 'Task TASK-1'",
          'status: To Do',
          "created_date: '2026-01-01 00:00'",
          'labels:',
          "  - 'area:db'",
          "  - 'state:owner'",
          '---',
          '',
          'Owner question: Ship it?',
          'Recommendation: Yes.',
        ].join('\n');
      }
      return [
        '---',
        'id: TASK-2',
        "title: 'Task TASK-2'",
        'status: To Do',
        "created_date: '2026-02-01 00:00'",
        'labels: []',
        '---',
        '',
        'Body.',
      ].join('\n');
    });

    await runBacklogDigest({ rootDir: '/repo' });

    const out = logSpy.mock.calls.flat().join('\n');
    const byAreaIndex = out.indexOf('## By area');
    const ownerQueueIndex = out.indexOf('## Owner queue');
    const oldestIndex = out.indexOf('## Oldest 20');
    expect(byAreaIndex).toBeGreaterThan(-1);
    expect(ownerQueueIndex).toBeGreaterThan(byAreaIndex);
    expect(oldestIndex).toBeGreaterThan(ownerQueueIndex);
    expect(out).toContain('- TASK-1 [] — Ship it? → Yes.');
  });

  it('excludes a Done state:owner task from the Owner queue section', async () => {
    mockStore([{ id: 'TASK-1', date: '2026-01-01', labels: ['state:owner'], status: 'Done' }]);

    await runBacklogDigest({ rootDir: '/repo' });

    const out = logSpy.mock.calls.flat().join('\n');
    const section = out.slice(out.indexOf('## Owner queue'), out.indexOf('## Half-finished'));
    expect(section).toContain('- (empty)');
    expect(section).not.toContain('TASK-1');
  });

  it('keeps a Deferred state:owner task in the Owner queue section (the documented exception)', async () => {
    mockStore([
      { id: 'TASK-1', date: '2026-01-01', labels: ['area:db', 'state:owner'], status: 'Deferred' },
    ]);
    vi.mocked(readFileSync).mockImplementation(() =>
      [
        '---',
        'id: TASK-1',
        "title: 'Task TASK-1'",
        'status: Deferred',
        "created_date: '2026-01-01 00:00'",
        'priority: medium',
        'labels:',
        "  - 'area:db'",
        "  - 'state:owner'",
        '---',
        '',
        'Owner question: Decide the deferred path?',
        'Recommendation: Keep parked.',
      ].join('\n')
    );

    await runBacklogDigest({ rootDir: '/repo' });

    const out = logSpy.mock.calls.flat().join('\n');
    const section = out.slice(out.indexOf('## Owner queue'), out.indexOf('## Half-finished'));
    expect(section).toContain('- TASK-1 [medium] — Decide the deferred path? → Keep parked.');
  });

  it('surfaces a single fired after: trigger in the header using the default clock', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 19, 12, 0, 0));
    mockStore([
      {
        id: 'TASK-1',
        date: '2026-01-01',
        status: 'Deferred',
        body: 'Promote when: after:2026-12-18.',
      },
    ]);

    await runBacklogDigest({ rootDir: '/repo' });

    const out = logSpy.mock.calls.flat().join('\n');
    expect(out).toContain('1 open tasks (1 deferred, 1 trigger fired)');
  });

  it('surfaces plural fired triggers beside in-progress and deferred counts', async () => {
    mockStore([
      { id: 'TASK-1', date: '2026-01-01', status: 'In Progress' },
      { id: 'TASK-2', date: '2026-01-02', status: 'Deferred', body: 'after:2026-12-01' },
      { id: 'TASK-3', date: '2026-01-03', status: 'Deferred', body: 'after:2026-12-18' },
      { id: 'TASK-4', date: '2026-01-04', status: 'Deferred', body: 'after:2027-02-01' },
    ]);

    await runBacklogDigest({ rootDir: '/repo', now: new Date(2026, 11, 19, 12, 0, 0) });

    const out = logSpy.mock.calls.flat().join('\n');
    expect(out).toContain('4 open tasks (1 in progress, 3 deferred, 2 triggers fired)');
  });

  it('does not count a Deferred after: date equal to today as fired', async () => {
    mockStore([{ id: 'TASK-1', date: '2026-01-01', status: 'Deferred', body: 'after:2026-12-19' }]);

    await runBacklogDigest({ rootDir: '/repo', now: new Date(2026, 11, 19, 12, 0, 0) });

    const out = logSpy.mock.calls.flat().join('\n');
    expect(out).toContain('1 open tasks (1 deferred)');
    expect(out).not.toContain('fired');
  });

  it('does not count an invalid after: date as fired', async () => {
    mockStore([{ id: 'TASK-1', date: '2026-01-01', status: 'Deferred', body: 'after:2027-13-45' }]);

    await runBacklogDigest({ rootDir: '/repo', now: new Date(2026, 11, 19, 12, 0, 0) });

    const out = logSpy.mock.calls.flat().join('\n');
    expect(out).toContain('1 open tasks (1 deferred)');
    expect(out).not.toContain('fired');
  });

  it('ignores past after: dates on To Do and Done tasks', async () => {
    mockStore([
      { id: 'TASK-1', date: '2026-01-01', status: 'To Do', body: 'after:2026-01-01' },
      { id: 'TASK-2', date: '2026-01-02', status: 'Done', body: 'after:2026-01-01' },
    ]);

    await runBacklogDigest({ rootDir: '/repo', now: new Date(2026, 11, 19, 12, 0, 0) });

    const out = logSpy.mock.calls.flat().join('\n');
    expect(out).toContain('1 open tasks\n');
    expect(out).not.toContain('fired');
    expect(out).not.toContain('## Fired triggers');
  });

  it('renders Fired triggers before By area sorted earliest-first when triggers fire', async () => {
    mockStore([
      { id: 'TASK-2', date: '2026-01-02', status: 'Deferred', body: 'after:2026-12-10' },
      {
        id: 'TASK-1',
        date: '2026-01-01',
        status: 'Deferred',
        body: 'after:2026-11-20 and after:2026-10-05',
      },
      { id: 'TASK-3', date: '2026-01-03', status: 'Deferred', body: 'after:2027-02-01' },
    ]);

    await runBacklogDigest({ rootDir: '/repo', now: new Date(2026, 11, 19, 12, 0, 0) });

    const out = logSpy.mock.calls.flat().join('\n');
    const firedIndex = out.indexOf('## Fired triggers');
    const byAreaIndex = out.indexOf('## By area');
    expect(firedIndex).toBeGreaterThan(-1);
    expect(byAreaIndex).toBeGreaterThan(firedIndex);
    const firedSection = out.slice(firedIndex, byAreaIndex);
    const task1Pos = firedSection.indexOf('- 2026-10-05  TASK-1  Task TASK-1');
    const task2Pos = firedSection.indexOf('- 2026-12-10  TASK-2  Task TASK-2');
    expect(task1Pos).toBeGreaterThan(-1);
    expect(task2Pos).toBeGreaterThan(task1Pos);
    expect(firedSection).not.toContain('TASK-3');
  });

  it('omits the Fired triggers section when no triggers have fired', async () => {
    mockStore([{ id: 'TASK-1', date: '2026-01-01', status: 'Deferred', body: 'after:2027-02-01' }]);

    await runBacklogDigest({ rootDir: '/repo', now: new Date(2026, 11, 19, 12, 0, 0) });

    const out = logSpy.mock.calls.flat().join('\n');
    expect(out).not.toContain('## Fired triggers');
  });

  it('renders Half-finished epics between Owner queue and Oldest 20 from cold/queue.md', async () => {
    const queueMd = [
      '### Half-finished — epics with shipped work and no slot',
      '',
      '| Epic | Remainder | Bin | Trigger / disposition |',
      '| --- | --- | --- | --- |',
      '| `doc-27` v2 Parity | parity BUILDS | gated | `doc-14` finishes |',
      '| `doc-24` Typing indicator | log investigation | pivoted → drain | TASK-1087 |',
    ].join('\n');
    mockStore([{ id: 'TASK-1', date: '2026-01-01', labels: ['area:db'] }], queueMd);

    await runBacklogDigest({ rootDir: '/repo' });

    const out = logSpy.mock.calls.flat().join('\n');
    const ownerIndex = out.indexOf('## Owner queue');
    const halfFinishedIndex = out.indexOf('## Half-finished epics');
    const oldestIndex = out.indexOf('## Oldest 20');
    expect(ownerIndex).toBeGreaterThan(-1);
    expect(halfFinishedIndex).toBeGreaterThan(ownerIndex);
    expect(oldestIndex).toBeGreaterThan(halfFinishedIndex);
    const section = out.slice(halfFinishedIndex, oldestIndex);
    expect(section).toContain('- `doc-27` v2 Parity [gated] — parity BUILDS → `doc-14` finishes');
    expect(section).toContain(
      '- `doc-24` Typing indicator [pivoted → drain] — log investigation → TASK-1087'
    );
  });

  it('prints - (none) in Half-finished epics when cold/queue.md is absent or has no rows', async () => {
    mockStore([{ id: 'TASK-1', date: '2026-01-01' }]);

    await runBacklogDigest({ rootDir: '/repo' });

    const outAbsent = logSpy.mock.calls.flat().join('\n');
    const absentSection = outAbsent.slice(
      outAbsent.indexOf('## Half-finished epics'),
      outAbsent.indexOf('## Oldest 20')
    );
    expect(absentSection).toContain('- (none)');

    logSpy.mockClear();
    mockStore(
      [{ id: 'TASK-1', date: '2026-01-01' }],
      '### Half-finished\n| Epic | Remainder | Bin | Trigger / disposition |\n| --- | --- | --- | --- |\n'
    );

    await runBacklogDigest({ rootDir: '/repo' });

    const outEmpty = logSpy.mock.calls.flat().join('\n');
    const emptySection = outEmpty.slice(
      outEmpty.indexOf('## Half-finished epics'),
      outEmpty.indexOf('## Oldest 20')
    );
    expect(emptySection).toContain('- (none)');
  });

  it('renders the Trend section after the header and before Fired triggers / By area with non-git fallback', async () => {
    mockStore([
      { id: 'TASK-1', date: '2026-01-01', status: 'Deferred', body: 'after:2026-12-10' },
      { id: 'TASK-2', date: '2026-01-02', labels: ['area:db'] },
    ]);
    process.exitCode = undefined;

    await runBacklogDigest({ rootDir: '/repo', now: new Date(2026, 11, 19, 12, 0, 0) });

    const out = logSpy.mock.calls.flat().join('\n');
    const headerIndex = out.indexOf('# Backlog briefing');
    const trendIndex = out.indexOf('## Trend (last 28 days — open tasks & weekly filed vs closed)');
    const firedIndex = out.indexOf('## Fired triggers');
    const byAreaIndex = out.indexOf('## By area');
    expect(headerIndex).toBe(0);
    expect(trendIndex).toBeGreaterThan(headerIndex);
    expect(firedIndex).toBeGreaterThan(trendIndex);
    expect(byAreaIndex).toBeGreaterThan(firedIndex);
    const trendSection = out.slice(trendIndex, firedIndex);
    expect(trendSection).toContain('- (git history unavailable)');
    expect(process.exitCode).toBeUndefined();
  });
});
