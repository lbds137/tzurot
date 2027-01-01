import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';

import {
  CARD_ARCHIVE_DIR,
  CARD_ARCHIVE_TASKS_DIR,
  CARD_COMPLETED_DIR,
  CARD_DOCS_DIR,
  CARD_STORE_DIR,
  CARD_STORE_DIRS_ANY_REF,
  CARD_TASKS_DIR,
  PLANNING_DIR,
  storeRelativePath,
} from './boardPaths.js';

const repoRoot = join(import.meta.dirname, '../../../..');

describe('boardPaths', () => {
  it('names the same store as backlog_directory in backlog.config.yml', () => {
    const config = parseYaml(readFileSync(join(repoRoot, 'backlog.config.yml'), 'utf-8')) as {
      backlog_directory: string;
    };
    expect(CARD_STORE_DIR).toBe(config.backlog_directory);
  });

  it('derives every store directory from CARD_STORE_DIR', () => {
    expect(CARD_TASKS_DIR).toBe(`${CARD_STORE_DIR}/tasks`);
    expect(CARD_DOCS_DIR).toBe(`${CARD_STORE_DIR}/docs`);
    expect(CARD_ARCHIVE_DIR).toBe(`${CARD_STORE_DIR}/archive`);
    expect(CARD_ARCHIVE_TASKS_DIR).toBe(`${CARD_STORE_DIR}/archive/tasks`);
    expect(CARD_COMPLETED_DIR).toBe(`${CARD_STORE_DIR}/completed`);
  });

  it('lists both places the store can be on another ref', () => {
    expect(CARD_STORE_DIRS_ANY_REF).toEqual(['tracker', 'backlog']);
  });

  it.each([
    ['tracker/tasks/task-1 - a.md', 'tasks/task-1 - a.md'],
    ['backlog/tasks/task-1 - a.md', 'tasks/task-1 - a.md'],
    ['planning/now.md', 'planning/now.md'],
  ])('strips the store directory from %s', (path, expected) => {
    expect(storeRelativePath(path)).toBe(expected);
  });

  it('keeps the planning files in planning/', () => {
    expect(PLANNING_DIR).toBe('planning');
  });
});
