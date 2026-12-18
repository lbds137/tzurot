/**
 * Deferred-status checks
 *
 * `Deferred` (backlog.config.yml, doc-68 step 1) parks a task on a signal: the
 * work starts when the trigger fires, not when someone picks it. Two things
 * keep a parked task honest, both enforced here over the open pool:
 *
 *  - A Deferred task carries a CHECKABLE trigger token in its body — an
 *    `after:YYYY-MM-DD` date or an `upstream:OWNER/REPO#N closed` reference.
 *    An `event:` token alone never qualifies: "when X happens" with no
 *    observable token is how a parked task silently stops being work. The
 *    drain surface for parked tasks is `pnpm tracker task list -s Deferred
 *    --plain`, which only reaches a human if the trigger tells them when to
 *    look.
 *
 *  - A Deferred task carries NO `state:*` label except `state:owner`: the
 *    residue check covers `state:ready|observable|dependent`, while
 *    `state:owner` is deliberately allowed — a parked task may still owe the
 *    owner a decision, and the digest's Owner queue self-filters on
 *    `state:owner` (see `backlogDigest.ts`). A parked task's selection is
 *    otherwise governed by its status (`-s Deferred`), not by the state
 *    vocabulary, so any other `state:*` label on one is filing residue — and
 *    unlike a startable task, no `state:*` value can rescue it (the state axis
 *    is startable-only in `checkTaskTriage`).
 *
 * Priority is deliberately NOT checked here: a Deferred task may keep priority
 * high — parked work is not demoted (owner standing rule).
 *
 * Not related to `check-deferred-refs.ts` (`dev:deferred-refs`), which is the
 * doc-reference reminder gate over changed files — "deferred" there refers to
 * follow-up references, not to this status.
 */

import { openTasks, type TrackerTask } from './trackerTasks.js';

/** The label prefix the state axis uses — startable tasks only. */
const STATE_LABEL_PREFIX = 'state:';

/**
 * The one `state:*` label a Deferred task may keep: the digest's Owner queue
 * self-filters on it (see `backlogDigest.ts`), so a parked task that still
 * owes the owner a decision keeps it.
 */
const OWNER_STATE_LABEL = 'state:owner';

/** A dated trigger token: an `after:YYYY-MM-DD` date. */
const AFTER_TRIGGER_PATTERN = /\bafter:\d{4}-\d{2}-\d{2}\b/;

/**
 * An upstream-issue-closed trigger token, e.g. `upstream:foo/bar#123 closed`.
 * Character classes rather than `\S+` throughout: two adjacent `\S+` terms can
 * exchange characters across the `/`, which `regexp/no-super-linear-backtracking`
 * rejects; these classes accept the same token set.
 */
const UPSTREAM_TRIGGER_PATTERN = /\bupstream:[^\s/]+\/[^\s#]+#\d+\s+closed\b/;

/**
 * Structural problems on open Deferred tasks: a missing checkable trigger, and
 * a `state:*` label that has no job on a parked task. The trigger token is read
 * from the task body (the `## Description` section lives inside it), the same
 * surface `parseOwnerLines` reads its lines from.
 */
export function checkDeferredTasks(tasks: TrackerTask[]): string[] {
  const problems: string[] = [];
  for (const task of openTasks(tasks)) {
    if (task.status.toLowerCase() !== 'deferred') {
      continue;
    }
    const stateLabels = task.labels.filter(
      label => label.startsWith(STATE_LABEL_PREFIX) && label !== OWNER_STATE_LABEL
    );
    if (stateLabels.length > 0) {
      problems.push(
        `${task.file}: Deferred task carries ${stateLabels.join(', ')} while parked — ` +
          'the state vocabulary must not overlap the Deferred status'
      );
    }
    if (!AFTER_TRIGGER_PATTERN.test(task.body) && !UPSTREAM_TRIGGER_PATTERN.test(task.body)) {
      problems.push(
        `${task.file}: Deferred task has no checkable trigger — add 'after:YYYY-MM-DD' or ` +
          `'upstream:OWNER/REPO#N closed' (event: alone never qualifies)`
      );
    }
  }
  return problems;
}
