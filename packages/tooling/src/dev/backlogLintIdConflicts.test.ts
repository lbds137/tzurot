import { describe, expect, it } from 'vitest';
import { checkArchiveIdConflicts, crossDirIdConflicts } from './backlogLintIdConflicts.js';
import { CARD_ARCHIVE_TASKS_DIR, CARD_COMPLETED_DIR, CARD_TASKS_DIR } from './boardPaths.js';

describe('checkArchiveIdConflicts', () => {
  it('passes when the two directories are disjoint', () => {
    expect(checkArchiveIdConflicts(['task-10 - live.md'], ['task-9 - archived.md'])).toEqual([]);
  });

  it('flags a task present in both directories, naming the id and both paths', () => {
    const [problem] = checkArchiveIdConflicts(
      ['task-544 - Some-task.md'],
      ['task-544 - Some-task.md']
    );
    expect(problem).toContain('task-544 is BOTH live and archived');
    expect(problem).toContain(`${CARD_TASKS_DIR}/task-544 - Some-task.md`);
    expect(problem).toContain(`${CARD_ARCHIVE_TASKS_DIR}/task-544 - Some-task.md`);
  });

  it('catches the overlap when the two copies were renamed apart', () => {
    // Comparing full filenames would miss this: the archive move and a later
    // title edit leave the same id under two different names, and the live copy
    // still answers every open-pool query.
    const [problem] = checkArchiveIdConflicts(
      ['task-544 - Renamed-after-the-move.md'],
      ['task-544 - Original-title.md']
    );
    expect(problem).toContain('task-544 is BOTH live and archived');
  });

  it('reports every overlapping id, not just the first', () => {
    const problems = checkArchiveIdConflicts(
      ['task-1 - a.md', 'task-2 - b.md', 'task-3 - c.md'],
      ['task-1 - a.md', 'task-3 - c.md']
    );
    expect(problems).toHaveLength(2);
    expect(problems.join('\n')).toContain('task-1 is BOTH');
    expect(problems.join('\n')).toContain('task-3 is BOTH');
    expect(problems.join('\n')).not.toContain('task-2');
  });

  it('is empty when the archive is empty — the ordinary state', () => {
    expect(checkArchiveIdConflicts(['task-1 - a.md'], [])).toEqual([]);
  });

  it('flags two files sharing an id INSIDE the archive, naming every copy', () => {
    // Same failure shape one directory over: each file looks correct alone, and
    // a last-writer-wins map would compare one and report neither.
    const problems = checkArchiveIdConflicts([], ['task-7 - original.md', 'task-7 - a-copy.md']);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('task-7 appears 2 times');
    expect(problems[0]).toContain('task-7 - original.md');
    expect(problems[0]).toContain('task-7 - a-copy.md');
  });

  it('names every archived copy when a live file collides with duplicated ones', () => {
    const [, liveProblem] = checkArchiveIdConflicts(
      ['task-7 - live.md'],
      ['task-7 - one.md', 'task-7 - two.md']
    );
    // FULL paths, asserted with their directory prefix — a bare-filename
    // assertion passes whether or not the second copy is prefixed, which is
    // exactly how the missing prefix survived into review.
    expect(liveProblem).toContain(`${CARD_ARCHIVE_TASKS_DIR}/task-7 - one.md`);
    expect(liveProblem).toContain(`${CARD_ARCHIVE_TASKS_DIR}/task-7 - two.md`);
    expect(liveProblem).toContain(`${CARD_TASKS_DIR}/task-7 - live.md`);
  });
});

describe('crossDirIdConflicts', () => {
  it('flags an id sitting in BOTH closed directories, naming both paths', () => {
    // The run's archived-vs-completed pass: neither copy is live, so the
    // live-vs-closed phrasing must NOT appear — this phrasing names the
    // double-count instead.
    const problems = crossDirIdConflicts(
      ['task-312 - Old-name.md'],
      CARD_ARCHIVE_TASKS_DIR,
      ['task-312 - Old-name.md'],
      CARD_COMPLETED_DIR
    );
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('task-312 appears in BOTH closed directories');
    expect(problems[0]).toContain(`${CARD_ARCHIVE_TASKS_DIR}/task-312 - Old-name.md`);
    expect(problems[0]).toContain(`${CARD_COMPLETED_DIR}/task-312 - Old-name.md`);
  });

  it('is empty when the two closed directories hold distinct ids', () => {
    expect(
      crossDirIdConflicts(
        ['task-20 - Archived elsewhere.md'],
        CARD_ARCHIVE_TASKS_DIR,
        ['task-21 - Completed elsewhere.md'],
        CARD_COMPLETED_DIR
      )
    ).toEqual([]);
  });

  it('reports every colliding id, not just the first', () => {
    const problems = crossDirIdConflicts(
      ['task-1 - a.md', 'task-2 - b.md'],
      CARD_ARCHIVE_TASKS_DIR,
      ['task-2 - b.md', 'task-3 - c.md'],
      CARD_COMPLETED_DIR
    );
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('task-2 appears in BOTH');
    expect(problems[0]).not.toContain('task-1');
  });
});
