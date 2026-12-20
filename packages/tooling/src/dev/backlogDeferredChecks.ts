/**
 * Deferred-status checks
 *
 * `Deferred` (backlog.config.yml, doc-68 step 1) parks a task on a signal: the
 * work starts when the trigger fires, not when someone picks it. Two things
 * keep a parked task honest, both enforced here over the open pool:
 *
 *  - A Deferred task carries a CHECKABLE trigger token in its body — a real
 *    `after:YYYY-MM-DD` calendar date (validated via `dayNumber`) or an
 *    `upstream:OWNER/REPO#N closed` reference. An `event:` token alone never
 *    qualifies: "when X happens" with no observable token is how a parked task
 *    silently stops being work. Impossible `after:` dates (e.g. non-existent
 *    month or day rollovers) are flagged by `checkDeferredTasks`, and
 *    `firedAfterTriggers` surfaces open Deferred tasks whose valid `after:`
 *    date is strictly earlier than today so `backlogDigest.ts` counts them in
 *    the header and lists them in a `## Fired triggers` section when any are
 *    past due. The drain surface
 *    for parked tasks is `pnpm tracker task list -s Deferred --plain`, which
 *    only reaches a human if the trigger tells them when to look.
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

import { OWNER_STATE_LABEL } from './backlogOwnerQueue.js';
import { dayNumber } from './cadence.js';
import { openTasks, type TrackerTask } from './trackerTasks.js';

/** The label prefix of the state axis. */
export const STATE_LABEL_PREFIX = 'state:';

/** A dated trigger token: an `after:YYYY-MM-DD` date. Global for `matchAll`. */
const AFTER_TRIGGER_PATTERN = /\bafter:(\d{4}-\d{2}-\d{2})\b/g;

/**
 * An upstream-issue-closed trigger token, e.g. `upstream:foo/bar#123 closed`.
 * Character classes rather than `\S+` throughout: two adjacent `\S+` terms can
 * exchange characters across the `/`, which `regexp/no-super-linear-backtracking`
 * rejects; these classes accept the same token set.
 */
const UPSTREAM_TRIGGER_PATTERN = /\bupstream:[^\s/]+\/[^\s#]+#\d+\s+closed\b/;

/** One open Deferred task whose `after:` trigger is past due. */
export interface FiredAfterTrigger {
  readonly task: TrackerTask;
  readonly earliestDate: string;
}

/**
 * Extract unique `after:YYYY-MM-DD` date strings from a task body, partitioned
 * into real calendar dates (`valid`, carrying their parsed day number) and
 * impossible ones (`invalid`), preserving first-seen order.
 */
function extractAfterTriggerDates(body: string): {
  valid: { date: string; day: number }[];
  invalid: string[];
} {
  const valid = new Map<string, number>();
  const invalid = new Set<string>();
  for (const match of body.matchAll(AFTER_TRIGGER_PATTERN)) {
    const date = match[1];
    const day = dayNumber(date);
    if (day !== null) {
      if (!valid.has(date)) {
        valid.set(date, day);
      }
    } else {
      invalid.add(date);
    }
  }
  return {
    valid: [...valid.entries()].map(([date, day]) => ({ date, day })),
    invalid: [...invalid],
  };
}

/**
 * Open Deferred tasks carrying at least one valid `after:YYYY-MM-DD` trigger
 * date strictly earlier than `today`, paired with their earliest past date and
 * sorted by `earliestDate` ascending then task id. Each matching task appears
 * once even when its body carries multiple past dates; invalid dates are
 * ignored, and an invalid `today` yields `[]`.
 */
export function firedAfterTriggers(tasks: TrackerTask[], today: string): FiredAfterTrigger[] {
  const todayDay = dayNumber(today);
  if (todayDay === null) {
    return [];
  }
  const fired: FiredAfterTrigger[] = [];
  for (const task of openTasks(tasks)) {
    if (task.status.toLowerCase() !== 'deferred') {
      continue;
    }
    const past = extractAfterTriggerDates(task.body).valid.filter(({ day }) => day < todayDay);
    if (past.length === 0) {
      continue;
    }
    const earliest = past.reduce((min, entry) => (entry.day < min.day ? entry : min));
    fired.push({ task, earliestDate: earliest.date });
  }
  return fired.sort(
    (a, b) =>
      a.earliestDate.localeCompare(b.earliestDate) ||
      a.task.id.localeCompare(b.task.id, undefined, { numeric: true })
  );
}

/**
 * Structural problems on open Deferred tasks: a `state:*` label that has no job
 * on a parked task (`state:owner` exempt), an invalid `after:` calendar date,
 * or a missing checkable trigger. Trigger tokens are read from the task body
 * (the `## Description` section lives inside it), the same surface
 * `parseOwnerLines` reads its lines from.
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
    const { valid, invalid } = extractAfterTriggerDates(task.body);
    for (const date of invalid) {
      problems.push(
        `${task.file}: Deferred task carries invalid after: date 'after:${date}' — ` +
          'must be a real YYYY-MM-DD calendar date'
      );
    }
    const hasValidTrigger = valid.length > 0 || UPSTREAM_TRIGGER_PATTERN.test(task.body);
    if (!hasValidTrigger && invalid.length === 0) {
      problems.push(
        `${task.file}: Deferred task has no checkable trigger — add 'after:YYYY-MM-DD' or ` +
          `'upstream:OWNER/REPO#N closed' (event: alone never qualifies)`
      );
    }
  }
  return problems;
}
