/**
 * Where the board lives, relative to the repo root: the card store (tasks and
 * docs of the pinned `backlog` CLI) and the planning files (`now.md`, the
 * queue, the cadence ledger).
 *
 * Every tool that reads the LIVE store in the working tree goes through these,
 * so moving the store is one edit here plus `backlog_directory` in
 * `backlog.config.yml` (the colocated test compares the two).
 */

/** Card store directory in the working tree. */
export const CARD_STORE_DIR = 'backlog';
/** Live task files. */
export const CARD_TASKS_DIR = `${CARD_STORE_DIR}/tasks`;
/** Theme and idea docs. */
export const CARD_DOCS_DIR = `${CARD_STORE_DIR}/docs`;
/** Root of the archive. */
export const CARD_ARCHIVE_DIR = `${CARD_STORE_DIR}/archive`;
/** Archived task files. */
export const CARD_ARCHIVE_TASKS_DIR = `${CARD_ARCHIVE_DIR}/tasks`;

/**
 * Archived Done cards (backlog.md 2.x): the CLI's migration moved them out of
 * `archive/tasks/`, which keeps only non-Done archived cards. The old
 * `tracker/` store predates the directory, so old refs never hold a
 * `completed/` directory — read it only under `CARD_STORE_DIR`.
 */
export const CARD_COMPLETED_DIR = `${CARD_STORE_DIR}/completed`;

/**
 * Every place the card store can be on a ref other than the working tree
 * (history, `origin/develop`): another ref can hold it in either place while a
 * move of the store travels from develop to main. Join with `tasks/`,
 * `archive/tasks/` or `docs/`, never read bare: old refs also keep planning
 * files under `backlog/`. Literal on purpose, not derived from `CARD_STORE_DIR`.
 */
export const CARD_STORE_DIRS_ANY_REF = ['tracker', 'backlog'] as const;

/**
 * A store path without its store directory, so one file compares equal whether
 * it was listed from either place.
 */
export function storeRelativePath(path: string): string {
  const store = CARD_STORE_DIRS_ANY_REF.find(dir => path.startsWith(`${dir}/`));
  return store === undefined ? path : path.slice(store.length + 1);
}

/** Planning files directory. */
export const PLANNING_DIR = 'planning';
