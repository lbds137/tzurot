import { beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import {
  checkFilenameIdAgreement,
  fileIdToken,
  loadTrackerTasks,
  openTasks,
  parseTaskFile,
  startableTasks,
  type TrackerTask,
} from './trackerTasks.js';
import { CARD_TASKS_DIR } from './boardPaths.js';

vi.mock('node:fs', () => ({
  existsSync: vi.fn(),
  readFileSync: vi.fn(),
  readdirSync: vi.fn(),
}));

beforeEach(() => {
  vi.resetAllMocks();
});

function frontmatter(lines: string[], body = 'Body text.'): string {
  return ['---', ...lines, '---', '', body].join('\n');
}

// Minimal parsed-task fixture shared by the openTasks and startableTasks
// describes — they exercise status filtering, so every field but `status` is
// inert and held identical across blocks.
function make(id: string, status: string): TrackerTask {
  return {
    id,
    title: id,
    status,
    createdDate: '2026-06-01',
    createdAt: '2026-06-01 00:00',
    labels: [],
    priority: 'medium',
    body: '',
    file: `tracker/tasks/${id}.md`,
  };
}

describe('parseTaskFile', () => {
  it('parses a single-quoted title with doubled-quote escapes', () => {
    const result = parseTaskFile(
      frontmatter([
        'id: TASK-100',
        "title: 'DiscordChannelFetcher''s follow-up'",
        'status: To Do',
        "created_date: '2026-05-16 00:00'",
        'labels: []',
      ]),
      'tracker/tasks/t.md'
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.task.title).toBe("DiscordChannelFetcher's follow-up");
      expect(result.task.id).toBe('TASK-100');
      expect(result.task.createdDate).toBe('2026-05-16');
      expect(result.task.body).toContain('Body text.');
    }
  });

  it('parses a double-quoted title (the store has both quoting styles)', () => {
    const result = parseTaskFile(
      frontmatter([
        'id: TASK-131',
        'title: "Monitor default-timeout (2500ms) routes that aren\'t obviously fast"',
        'status: To Do',
        "created_date: '2026-06-01 00:00'",
      ]),
      'tracker/tasks/t.md'
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.task.title).toContain("aren't obviously fast");
    }
  });

  it('parses block-style label lists and keeps only strings', () => {
    const result = parseTaskFile(
      frontmatter([
        'id: TASK-1',
        "title: 'Labeled'",
        'status: To Do',
        "created_date: '2026-06-01 00:00'",
        'labels:',
        "  - 'area:db'",
        "  - 'area:redis'",
      ]),
      'tracker/tasks/t.md'
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.task.labels).toEqual(['area:db', 'area:redis']);
    }
  });

  it('parses the priority field, defaulting to empty string when absent', () => {
    const withPriority = parseTaskFile(
      frontmatter([
        'id: TASK-2',
        "title: 'Prioritized'",
        'status: To Do',
        "created_date: '2026-06-01 00:00'",
        'priority: high',
      ]),
      'tracker/tasks/t.md'
    );
    expect(withPriority.ok).toBe(true);
    if (withPriority.ok) {
      expect(withPriority.task.priority).toBe('high');
    }

    const without = parseTaskFile(
      frontmatter([
        'id: TASK-3',
        "title: 'Unprioritized'",
        'status: To Do',
        "created_date: '2026-06-01 00:00'",
      ]),
      'tracker/tasks/t.md'
    );
    expect(without.ok).toBe(true);
    if (without.ok) {
      expect(without.task.priority).toBe('');
    }
  });

  it('parses merged_into when present, and defaults to null when absent or non-string', () => {
    const withMergedInto = parseTaskFile(
      frontmatter([
        'id: TASK-4',
        "title: 'Merged'",
        'status: Merged',
        'merged_into: TASK-42',
        "created_date: '2026-06-01 00:00'",
      ]),
      'tracker/tasks/t.md'
    );
    expect(withMergedInto.ok).toBe(true);
    if (withMergedInto.ok) {
      expect(withMergedInto.task.mergedInto).toBe('TASK-42');
    }

    const without = parseTaskFile(
      frontmatter([
        'id: TASK-5',
        "title: 'Unmerged'",
        'status: To Do',
        "created_date: '2026-06-01 00:00'",
      ]),
      'tracker/tasks/t.md'
    );
    expect(without.ok).toBe(true);
    if (without.ok) {
      expect(without.task.mergedInto).toBeNull();
    }

    const empty = parseTaskFile(
      frontmatter([
        'id: TASK-6',
        "title: 'Empty merged_into'",
        'status: Merged',
        "merged_into: '   '",
        "created_date: '2026-06-01 00:00'",
      ]),
      'tracker/tasks/t.md'
    );
    expect(empty.ok).toBe(true);
    if (empty.ok) {
      expect(empty.task.mergedInto).toBeNull();
    }

    const nonString = parseTaskFile(
      frontmatter([
        'id: TASK-7',
        "title: 'Numeric merged_into'",
        'status: Merged',
        'merged_into: 42',
        "created_date: '2026-06-01 00:00'",
      ]),
      'tracker/tasks/t.md'
    );
    expect(nonString.ok).toBe(true);
    if (nonString.ok) {
      expect(nonString.task.mergedInto).toBeNull();
    }
  });

  it('rejects a file with no frontmatter block', () => {
    const result = parseTaskFile('just prose, no frontmatter', 'tracker/tasks/broken.md');
    expect(result).toEqual({ ok: false, problem: 'tracker/tasks/broken.md: no frontmatter block' });
  });

  it('rejects frontmatter that is not valid YAML', () => {
    const result = parseTaskFile(
      frontmatter(['id: TASK-1', 'title: "unclosed']),
      'tracker/tasks/bad.md'
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.problem).toContain('not valid YAML');
    }
  });

  it('rejects frontmatter missing id or title', () => {
    const result = parseTaskFile(
      frontmatter(['status: To Do', "created_date: '2026-06-01 00:00'"]),
      'tracker/tasks/anon.md'
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.problem).toContain('missing id or title');
    }
  });

  it('rejects frontmatter missing a parseable created_date (the aging anchor)', () => {
    const result = parseTaskFile(
      frontmatter(['id: TASK-1', "title: 'Dateless'", 'status: To Do']),
      'tracker/tasks/dateless.md'
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.problem).toContain('created_date');
    }
  });
});

describe('loadTrackerTasks', () => {
  it('reports a missing store directory as a problem', () => {
    vi.mocked(existsSync).mockReturnValue(false);
    expect(loadTrackerTasks('/repo')).toEqual({
      tasks: [],
      problems: [`${CARD_TASKS_DIR}/ not found`],
    });
  });

  it('loads parseable tasks and reports broken ones per-file', () => {
    vi.mocked(existsSync).mockReturnValue(true);
    vi.mocked(readdirSync).mockReturnValue([
      'task-1 - ok.md',
      'task-2 - broken.md',
      'notes.txt',
    ] as unknown as ReturnType<typeof readdirSync>);
    vi.mocked(readFileSync).mockImplementation(path => {
      if (String(path).endsWith('task-1 - ok.md')) {
        return frontmatter([
          'id: TASK-1',
          "title: 'Fine'",
          'status: To Do',
          "created_date: '2026-06-01 00:00'",
        ]);
      }
      return 'broken';
    });

    const { tasks, problems } = loadTrackerTasks('/repo');
    expect(tasks.map(t => t.id)).toEqual(['TASK-1']);
    expect(problems).toEqual([`${CARD_TASKS_DIR}/task-2 - broken.md: no frontmatter block`]);
    // notes.txt is not a task file and must not be read at all
    expect(
      vi.mocked(readFileSync).mock.calls.every(([p]) => !String(p).endsWith('notes.txt'))
    ).toBe(true);
  });
});

describe('parseTaskFile createdAt', () => {
  it('keeps the full quoted timestamp and the day-level createdDate', () => {
    const result = parseTaskFile(
      frontmatter([
        'id: TASK-200',
        "title: 'Quoted stamp'",
        "created_date: '2026-08-07T00:54:00Z'",
      ]),
      'tracker/tasks/t.md'
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.task.createdAt).toBe('2026-08-07T00:54:00Z');
      expect(result.task.createdDate).toBe('2026-08-07');
    }
  });

  it('keeps an unquoted ISO-with-Z stamp as the exact string', () => {
    const result = parseTaskFile(
      frontmatter(['id: TASK-202', "title: 'Unquoted ISO'", 'created_date: 2026-06-01T12:00:00Z']),
      'tracker/tasks/t.md'
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.task.createdAt).toBe('2026-06-01T12:00:00Z');
      expect(result.task.createdDate).toBe('2026-06-01');
    }
  });

  it('keeps the time part of an unquoted minute-precision stamp', () => {
    const result = parseTaskFile(
      frontmatter(['id: TASK-201', "title: 'Unquoted stamp'", 'created_date: 2026-06-01 12:00']),
      'tracker/tasks/t.md'
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.task.createdAt).toBe('2026-06-01 12:00');
      expect(result.task.createdDate).toBe('2026-06-01');
    }
  });
});

describe('openTasks', () => {
  it('filters out Done tasks case-insensitively', () => {
    const open = openTasks([
      make('TASK-1', 'To Do'),
      make('TASK-2', 'Done'),
      make('TASK-3', 'In Progress'),
    ]);
    expect(open.map(t => t.id)).toEqual(['TASK-1', 'TASK-3']);
  });

  it('also filters out Ruled Out tasks case-insensitively — a ruled-out exit like Done', () => {
    const open = openTasks([
      make('TASK-1', 'To Do'),
      make('TASK-2', 'Ruled Out'),
      make('TASK-3', 'ruled out'),
    ]);
    expect(open.map(t => t.id)).toEqual(['TASK-1']);
  });

  it('also filters out Merged tasks case-insensitively — a folded exit like Done', () => {
    const open = openTasks([
      make('TASK-1', 'To Do'),
      make('TASK-2', 'Merged'),
      make('TASK-3', 'merged'),
    ]);
    expect(open.map(t => t.id)).toEqual(['TASK-1']);
  });

  it('still includes Deferred tasks — parked work is open, just not startable', () => {
    const open = openTasks([make('TASK-1', 'To Do'), make('TASK-2', 'Deferred')]);
    expect(open.map(t => t.id)).toEqual(['TASK-1', 'TASK-2']);
  });
});

describe('startableTasks', () => {
  it('excludes Deferred tasks — parked on a checkable trigger, not startable work', () => {
    const startable = startableTasks([
      make('TASK-1', 'To Do'),
      make('TASK-2', 'Deferred'),
      make('TASK-3', 'In Progress'),
    ]);
    expect(startable.map(t => t.id)).toEqual(['TASK-1', 'TASK-3']);
  });

  it('still excludes the exits openTasks excludes (Done, Merged, Ruled Out)', () => {
    const startable = startableTasks([
      make('TASK-1', 'Done'),
      make('TASK-2', 'Ruled Out'),
      make('TASK-3', 'To Do'),
      make('TASK-4', 'Merged'),
    ]);
    expect(startable.map(t => t.id)).toEqual(['TASK-3']);
  });
});

describe('fileIdToken', () => {
  it('takes the id before the title separator and lowercases it', () => {
    expect(fileIdToken('tracker/tasks/TASK-453 - Some title.md')).toBe('task-453');
  });

  it('strips .md from a title-less filename', () => {
    expect(fileIdToken('tracker/tasks/task-453.md')).toBe('task-453');
  });
});

describe('checkFilenameIdAgreement', () => {
  const taskAt = (file: string, id: string): TrackerTask => ({
    id,
    title: 'T',
    status: 'To Do',
    createdDate: '2026-06-01',
    createdAt: '2026-06-01 00:00',
    labels: [],
    priority: 'medium',
    body: '',
    file,
  });

  it('returns no problems when the filename id matches the frontmatter id', () => {
    expect(checkFilenameIdAgreement([taskAt('tracker/tasks/task-12 - Foo.md', 'TASK-12')])).toEqual(
      []
    );
  });

  it('names both ids when the filename id disagrees with the frontmatter id', () => {
    const problems = checkFilenameIdAgreement([
      taskAt('tracker/tasks/task-12 - Foo.md', 'TASK-13'),
    ]);

    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('filename id task-12 does not match frontmatter id TASK-13');
  });

  it('compares case-insensitively', () => {
    expect(checkFilenameIdAgreement([taskAt('tracker/tasks/TASK-12 - x.md', 'task-12')])).toEqual(
      []
    );
  });

  it('accepts a title-less filename whose id matches', () => {
    expect(checkFilenameIdAgreement([taskAt('tracker/tasks/task-12.md', 'TASK-12')])).toEqual([]);
  });
});
