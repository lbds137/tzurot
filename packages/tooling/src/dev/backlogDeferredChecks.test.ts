import { describe, expect, it } from 'vitest';
import { checkDeferredTasks, firedAfterTriggers } from './backlogDeferredChecks.js';
import type { TrackerTask } from './trackerTasks.js';

function task(overrides: Partial<TrackerTask> = {}): TrackerTask {
  return {
    id: 'TASK-1',
    title: 'A parked task',
    status: 'Deferred',
    createdDate: '2026-05-16',
    createdAt: '2026-05-16 00:00',
    labels: ['area:db', 'size:S'],
    priority: 'medium',
    body: '## Description\n\nPromote when: after:2027-03-01.\n',
    file: 'tracker/tasks/task-1 - a-task.md',
    ...overrides,
  };
}

describe('checkDeferredTasks', () => {
  it('passes a Deferred task carrying an after: date trigger', () => {
    expect(checkDeferredTasks([task()])).toEqual([]);
  });

  it('passes a Deferred task carrying an upstream-issue-closed trigger', () => {
    expect(
      checkDeferredTasks([task({ body: 'Promote when: upstream:foo/bar#123 closed.' })])
    ).toEqual([]);
  });

  it('matches the status case-insensitively and finds the trigger anywhere in the body', () => {
    expect(
      checkDeferredTasks([
        task({
          status: 'deferred',
          body: 'Frontmatter notes.\n\n## Description\n\nafter:2027-03-01',
        }),
      ])
    ).toEqual([]);
  });

  it('flags a Deferred task with only an event: token — event: alone never qualifies', () => {
    const problems = checkDeferredTasks([task({ body: 'Promote when: event:someone-asks.' })]);
    expect(problems).toEqual([
      'tracker/tasks/task-1 - a-task.md: Deferred task has no checkable trigger — ' +
        "add 'after:YYYY-MM-DD' or 'upstream:OWNER/REPO#N closed' (event: alone never qualifies)",
    ]);
  });

  it('flags a Deferred task with no trigger token at all', () => {
    const problems = checkDeferredTasks([task({ body: 'Someday, when it feels right.' })]);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('no checkable trigger');
  });

  it('flags a Deferred task carrying a state:* label even with a valid trigger', () => {
    const problems = checkDeferredTasks([
      task({ labels: ['area:db', 'size:S', 'state:observable'] }),
    ]);
    expect(problems).toEqual([
      'tracker/tasks/task-1 - a-task.md: Deferred task carries state:observable while parked — ' +
        'the state vocabulary must not overlap the Deferred status',
    ]);
  });

  it('exempts state:owner — a parked task may owe the owner a decision', () => {
    expect(checkDeferredTasks([task({ labels: ['area:db', 'size:S', 'state:owner'] })])).toEqual(
      []
    );
  });

  it('reports every offending state:* label on one Deferred task in a single problem', () => {
    const problems = checkDeferredTasks([
      task({ labels: ['area:db', 'state:observable', 'state:ready'] }),
    ]);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('state:observable');
    expect(problems[0]).toContain('state:ready');
  });

  it('reports residue and missing-trigger problems independently', () => {
    const problems = checkDeferredTasks([
      task({
        labels: ['area:db', 'size:S', 'state:observable'],
        body: 'Someday, when it feels right.',
      }),
    ]);
    expect(problems).toHaveLength(2);
    expect(problems.some(problem => problem.includes('carries state:observable'))).toBe(true);
    expect(problems.some(problem => problem.includes('no checkable trigger'))).toBe(true);
  });

  it('passes a Deferred task holding priority high — parked work is not demoted', () => {
    expect(checkDeferredTasks([task({ priority: 'high' })])).toEqual([]);
  });

  it('ignores tasks with any other status', () => {
    expect(checkDeferredTasks([task({ status: 'To Do', body: '', priority: 'high' })])).toEqual([]);
    expect(checkDeferredTasks([task({ status: 'Merged', body: '', priority: 'high' })])).toEqual(
      []
    );
    expect(checkDeferredTasks([task({ status: 'Ruled Out', body: '', priority: 'high' })])).toEqual(
      []
    );
    expect(checkDeferredTasks([task({ status: 'Done', body: '', priority: 'high' })])).toEqual([]);
  });

  it('flags impossible calendar dates without emitting a duplicate missing-trigger problem', () => {
    for (const bad of ['2027-13-45', '2026-02-29', '2027-04-31']) {
      const problems = checkDeferredTasks([task({ body: `Promote when: after:${bad}.` })]);
      expect(problems).toEqual([
        'tracker/tasks/task-1 - a-task.md: Deferred task carries invalid after: date ' +
          `'after:${bad}' — must be a real YYYY-MM-DD calendar date`,
      ]);
    }
  });

  it('accepts a valid leap-day after: trigger', () => {
    expect(checkDeferredTasks([task({ body: 'Promote when: after:2028-02-29.' })])).toEqual([]);
  });

  it('still flags an invalid after: date sitting beside a valid trigger', () => {
    const withUpstream = checkDeferredTasks([
      task({ body: 'after:2027-13-45 or upstream:foo/bar#123 closed.' }),
    ]);
    expect(withUpstream).toEqual([
      'tracker/tasks/task-1 - a-task.md: Deferred task carries invalid after: date ' +
        "'after:2027-13-45' — must be a real YYYY-MM-DD calendar date",
    ]);

    const withValidAfter = checkDeferredTasks([
      task({ body: 'after:2027-13-45 and after:2027-03-01.' }),
    ]);
    expect(withValidAfter).toEqual([
      'tracker/tasks/task-1 - a-task.md: Deferred task carries invalid after: date ' +
        "'after:2027-13-45' — must be a real YYYY-MM-DD calendar date",
    ]);
  });

  it('deduplicates repeated invalid after: tokens and reports distinct ones', () => {
    const problems = checkDeferredTasks([
      task({ body: 'after:2027-13-45, after:2027-13-45, and after:2026-02-29.' }),
    ]);
    expect(problems).toEqual([
      'tracker/tasks/task-1 - a-task.md: Deferred task carries invalid after: date ' +
        "'after:2027-13-45' — must be a real YYYY-MM-DD calendar date",
      'tracker/tasks/task-1 - a-task.md: Deferred task carries invalid after: date ' +
        "'after:2026-02-29' — must be a real YYYY-MM-DD calendar date",
    ]);
  });
});

describe('firedAfterTriggers', () => {
  it('returns a Deferred task whose after: date is strictly earlier than today', () => {
    const past = task({ id: 'TASK-1', body: 'Promote when: after:2026-12-18.' });
    expect(firedAfterTriggers([past], '2026-12-19')).toEqual([
      { task: past, earliestDate: '2026-12-18' },
    ]);
  });

  it('excludes a Deferred task whose after: date is equal to today', () => {
    const equal = task({ id: 'TASK-1', body: 'Promote when: after:2026-12-19.' });
    expect(firedAfterTriggers([equal], '2026-12-19')).toEqual([]);
  });

  it('excludes a Deferred task whose after: date is in the future', () => {
    const future = task({ id: 'TASK-1', body: 'Promote when: after:2026-12-20.' });
    expect(firedAfterTriggers([future], '2026-12-19')).toEqual([]);
  });

  it('returns a Deferred task with multiple past after: dates only once with its earliestDate', () => {
    const multiPast = task({
      id: 'TASK-1',
      body: 'after:2026-11-01 and after:2026-10-01.',
    });
    expect(firedAfterTriggers([multiPast], '2026-12-19')).toEqual([
      { task: multiPast, earliestDate: '2026-10-01' },
    ]);
  });

  it('sorts fired triggers by earliestDate ascending then task id', () => {
    const later = task({ id: 'TASK-1', body: 'after:2026-11-15.' });
    const earlierB = task({ id: 'TASK-3', body: 'after:2026-10-01.' });
    const earlierA = task({ id: 'TASK-2', body: 'after:2026-10-01.' });
    expect(firedAfterTriggers([later, earlierB, earlierA], '2026-12-19')).toEqual([
      { task: earlierA, earliestDate: '2026-10-01' },
      { task: earlierB, earliestDate: '2026-10-01' },
      { task: later, earliestDate: '2026-11-15' },
    ]);
  });

  it('orders multi-digit task ids numerically on the same earliestDate (TASK-999 before TASK-1000)', () => {
    const thousand = task({ id: 'TASK-1000', body: 'after:2026-10-01.' });
    const nineNinetyNine = task({ id: 'TASK-999', body: 'after:2026-10-01.' });
    expect(firedAfterTriggers([thousand, nineNinetyNine], '2026-12-19')).toEqual([
      { task: nineNinetyNine, earliestDate: '2026-10-01' },
      { task: thousand, earliestDate: '2026-10-01' },
    ]);
  });

  it('returns a Deferred task carrying one past and one future after: date', () => {
    const mixed = task({
      id: 'TASK-1',
      body: 'after:2026-12-18 and after:2027-02-01.',
    });
    expect(firedAfterTriggers([mixed], '2026-12-19')).toEqual([
      { task: mixed, earliestDate: '2026-12-18' },
    ]);
  });

  it('excludes Deferred tasks with only an invalid after: date or an upstream: trigger', () => {
    const invalidOnly = task({ id: 'TASK-1', body: 'Promote when: after:2027-13-45.' });
    const upstreamOnly = task({
      id: 'TASK-2',
      body: 'Promote when: upstream:foo/bar#123 closed.',
    });
    expect(firedAfterTriggers([invalidOnly, upstreamOnly], '2026-12-19')).toEqual([]);
  });

  it('ignores non-Deferred tasks even when they carry a past after: date', () => {
    const tasks = ['To Do', 'In Progress', 'Done', 'Merged', 'Ruled Out'].map((status, index) =>
      task({
        id: `TASK-${index + 1}`,
        status,
        body: 'Promote when: after:2026-01-01.',
      })
    );
    expect(firedAfterTriggers(tasks, '2026-12-19')).toEqual([]);
  });

  it('returns an empty list when today is not a real calendar date', () => {
    const past = task({ id: 'TASK-1', body: 'Promote when: after:2026-12-18.' });
    expect(firedAfterTriggers([past], '2026-13-99')).toEqual([]);
  });
});
