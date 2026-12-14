import { beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { ORIGIN_TASKS_TIMEOUT_MS, readOriginTaskCreatedAt } from './originTaskReads.js';

vi.mock('node:child_process', () => ({
  execFileSync: vi.fn(),
}));

beforeEach(() => {
  vi.resetAllMocks();
});

const TASK_CONTENT = [
  '---',
  'id: TASK-451',
  "title: 'Old title'",
  'status: To Do',
  "created_date: '2026-06-01 09:30'",
  'labels: []',
  '---',
  '',
  'Body.',
].join('\n');

describe('readOriginTaskCreatedAt', () => {
  it('returns the origin file created_date at full precision (the time part is kept)', () => {
    vi.mocked(execFileSync).mockReturnValue(TASK_CONTENT);

    expect(readOriginTaskCreatedAt('/repo', 'tracker/tasks/task-451 - old-title.md')).toBe(
      '2026-06-01 09:30'
    );
  });

  it('reads the file from origin/develop with argv (no shell), bounded by the timeout', () => {
    vi.mocked(execFileSync).mockReturnValue(TASK_CONTENT);

    readOriginTaskCreatedAt('/repo', 'tracker/tasks/task-451 - old-title.md');

    expect(execFileSync).toHaveBeenCalledWith(
      'git',
      ['show', 'origin/develop:tracker/tasks/task-451 - old-title.md'],
      expect.objectContaining({ cwd: '/repo', timeout: ORIGIN_TASKS_TIMEOUT_MS })
    );
  });

  it('returns null when git show fails (fail toward reporting)', () => {
    vi.mocked(execFileSync).mockImplementation(() => {
      throw new Error('fatal: path does not exist');
    });

    expect(readOriginTaskCreatedAt('/repo', 'tracker/tasks/gone.md')).toBeNull();
  });

  it('returns null when the origin content does not parse as a task', () => {
    vi.mocked(execFileSync).mockReturnValue('no frontmatter here\n');

    expect(readOriginTaskCreatedAt('/repo', 'tracker/tasks/task-451.md')).toBeNull();
  });
});
