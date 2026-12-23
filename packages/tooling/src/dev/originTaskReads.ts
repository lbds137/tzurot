/**
 * Git reads of the task store on `origin/develop`, for the cross-branch task-id
 * collision check in `backlogLint.ts`.
 *
 * Every read is bounded by `ORIGIN_TASKS_TIMEOUT_MS` and fails soft: a stalled
 * or failed git call is a normal answer (`resolvable: false`, or `null`), never
 * a thrown error, because this runs inside `pnpm quality` and CI.
 */

import { execFileSync } from 'node:child_process';
import { CARD_STORE_DIRS_ANY_REF } from './boardPaths.js';
import { parseTaskFile } from './trackerTasks.js';

/**
 * The live task files as they exist on `origin/develop`, or the fact that the ref
 * could not be resolved.
 *
 * Both places the store can be on a ref are listed (`CARD_STORE_DIRS_ANY_REF`);
 * `ls-tree` with a pathspec that matches nothing prints nothing and exits 0.
 *
 * The CLI's id allocator is branch-aware when `backlog.config.yml`'s
 * branch-awareness keys hold (`backlogConfigGate.ts`): it counts task ids on
 * local branches, fetched remote branches, and the archive. It still cannot see
 * a task on an UNPUSHED branch in another clone or (by its config, unprobed) a
 * branch older than `active_branch_days`, and a failed fetch is unprobed, so the
 * same id can be handed out twice across clones. Neither branch's own lint can
 * see that — the collision only exists in the union — so the comparison has to
 * reach outside the working tree.
 */
export interface OriginTaskListing {
  /**
   * False when `origin/develop` could not be resolved (a failed fetch, or a
   * checkout that never fetched the ref).
   */
  resolvable: boolean;
  /** Repo-root-relative task file paths on origin/develop. */
  files: string[];
}

/**
 * Bound on every origin read here. This runs inside `pnpm quality` and CI;
 * a stalled git must degrade to the documented fail-soft answer rather than
 * hang the gate.
 */
export const ORIGIN_TASKS_TIMEOUT_MS = 15_000;

/** Read the origin listing via git; unresolvable is a normal, non-fatal answer. */
export function readOriginTaskFiles(rootDir: string): OriginTaskListing {
  try {
    execFileSync('git', ['rev-parse', '--verify', 'origin/develop'], {
      cwd: rootDir,
      stdio: 'ignore',
      timeout: ORIGIN_TASKS_TIMEOUT_MS,
    });
  } catch {
    return { resolvable: false, files: [] };
  }
  try {
    const raw = execFileSync(
      'git',
      [
        'ls-tree',
        '-r',
        '--name-only',
        'origin/develop',
        '--',
        ...CARD_STORE_DIRS_ANY_REF.map(dir => `${dir}/tasks/`),
      ],
      {
        cwd: rootDir,
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: ORIGIN_TASKS_TIMEOUT_MS,
      }
    );
    return {
      resolvable: true,
      files: raw
        .split('\n')
        .map(line => line.trim())
        .filter(line => line.endsWith('.md')),
    };
  } catch {
    return { resolvable: false, files: [] };
  }
}

/**
 * The full-precision `created_date` (`TrackerTask.createdAt`) of one task file on
 * `origin/develop`, or `null`
 * when the read or the parse fails. Null is the fail-toward-reporting answer for
 * the rename check in `checkOriginIdCollisions`.
 *
 * `path` is a repo-root-relative path from `readOriginTaskFiles`. It goes to git
 * as one argv element (no shell), so it is never interpolated into a command.
 */
export function readOriginTaskCreatedAt(rootDir: string, path: string): string | null {
  try {
    const content = execFileSync('git', ['show', `origin/develop:${path}`], {
      cwd: rootDir,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: ORIGIN_TASKS_TIMEOUT_MS,
    });
    const parsed = parseTaskFile(content, path);
    return parsed.ok ? parsed.task.createdAt : null;
  } catch {
    return null;
  }
}
