import { describe, expect, it } from 'vitest';
import { checkDeferredTasks } from './backlogDeferredChecks.js';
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
    expect(checkDeferredTasks([task({ status: 'Ruled Out', body: '', priority: 'high' })])).toEqual(
      []
    );
    expect(checkDeferredTasks([task({ status: 'Done', body: '', priority: 'high' })])).toEqual([]);
  });
});
