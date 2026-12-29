import { describe, expect, it } from 'vitest';
import { checkMergedTasks } from './backlogMergedChecks.js';
import type { TrackerTask } from './trackerTasks.js';

function task(overrides: Partial<TrackerTask> = {}): TrackerTask {
  return {
    id: 'TASK-1',
    title: 'A merged task',
    status: 'Merged',
    mergedInto: 'TASK-2',
    createdDate: '2026-05-16',
    createdAt: '2026-05-16 00:00',
    labels: ['area:tooling', 'size:S'],
    priority: 'medium',
    body: '',
    file: 'backlog/tasks/task-1 - merged.md',
    ...overrides,
  };
}

describe('checkMergedTasks', () => {
  it('passes when merged_into names an existing live card (case-insensitively)', () => {
    const live = [
      task({ id: 'TASK-1', mergedInto: 'task-2' }),
      task({ id: 'TASK-2', status: 'To Do', mergedInto: null, file: 'backlog/tasks/task-2.md' }),
    ];
    expect(checkMergedTasks(live)).toEqual([]);
  });

  it('passes when merged_into names an existing archived card', () => {
    const live = [task({ id: 'TASK-1', mergedInto: 'TASK-99' })];
    const archived = [
      task({
        id: 'TASK-99',
        status: 'Done',
        mergedInto: null,
        file: 'backlog/archive/tasks/task-99.md',
      }),
    ];
    expect(checkMergedTasks(live, archived)).toEqual([]);
  });

  it('passes a valid merge chain ending at a non-Merged card', () => {
    const live = [
      task({ id: 'TASK-3', mergedInto: 'TASK-2', file: 'backlog/tasks/task-3.md' }),
      task({ id: 'TASK-2', mergedInto: 'TASK-1', file: 'backlog/tasks/task-2.md' }),
      task({ id: 'TASK-1', status: 'To Do', mergedInto: null, file: 'backlog/tasks/task-1.md' }),
    ];
    expect(checkMergedTasks(live)).toEqual([]);
  });

  it('ignores non-Merged cards regardless of merged_into', () => {
    const live = ['To Do', 'In Progress', 'Deferred', 'Ruled Out', 'Done'].map((status, index) =>
      task({ id: `TASK-${index + 1}`, status, mergedInto: null })
    );
    expect(checkMergedTasks(live)).toEqual([]);
  });

  it('flags missing, empty, or whitespace-only merged_into', () => {
    for (const mergedInto of [undefined, null, '', '   ']) {
      const problems = checkMergedTasks([task({ mergedInto })]);
      expect(problems).toEqual([
        "backlog/tasks/task-1 - merged.md: Merged task has no 'merged_into:' frontmatter field (expected 'merged_into: TASK-N')",
      ]);
    }
  });

  it('flags a merged_into target that does not exist in live or archived stores', () => {
    const problems = checkMergedTasks([task({ id: 'TASK-1', mergedInto: 'TASK-404' })]);
    expect(problems).toEqual([
      "backlog/tasks/task-1 - merged.md: Merged task names merged_into 'TASK-404', which does not exist in this backlog",
    ]);
  });

  it('flags a self-merge', () => {
    const problems = checkMergedTasks([task({ id: 'TASK-1', mergedInto: 'task-1' })]);
    expect(problems).toEqual([
      "backlog/tasks/task-1 - merged.md: Merged task names itself in 'merged_into: task-1'",
    ]);
  });

  it('flags a two-node merged_into cycle', () => {
    const live = [
      task({ id: 'TASK-1', mergedInto: 'TASK-2', file: 'backlog/tasks/task-1.md' }),
      task({ id: 'TASK-2', mergedInto: 'TASK-1', file: 'backlog/tasks/task-2.md' }),
    ];
    const problems = checkMergedTasks(live);
    expect(problems).toHaveLength(2);
    expect(problems[0]).toContain("has a 'merged_into:' cycle (TASK-1 → TASK-2 → TASK-1)");
    expect(problems[1]).toContain("has a 'merged_into:' cycle (TASK-2 → TASK-1 → TASK-2)");
  });

  it('flags a three-node chain leading into a cycle', () => {
    const live = [
      task({ id: 'TASK-1', mergedInto: 'TASK-2', file: 'backlog/tasks/task-1.md' }),
      task({ id: 'TASK-2', mergedInto: 'TASK-3', file: 'backlog/tasks/task-2.md' }),
      task({ id: 'TASK-3', mergedInto: 'TASK-2', file: 'backlog/tasks/task-3.md' }),
    ];
    const problems = checkMergedTasks(live);
    expect(problems).toHaveLength(3);
    expect(problems[0]).toContain("has a 'merged_into:' cycle (TASK-1 → TASK-2 → TASK-3 → TASK-2)");
  });
});
