/**
 * Merged-status checks
 *
 * `Merged` (backlog.config.yml) marks a task card folded into another card in
 * the same backlog. Every live `Merged` card carries `merged_into: TASK-N` in
 * frontmatter naming a real card (live or archived), not itself, and not part
 * of a `merged_into:` cycle.
 */

import type { TrackerTask } from './trackerTasks.js';

function findMergedCycle(
  selfUpper: string,
  targetUpper: string,
  liveById: ReadonlyMap<string, TrackerTask>
): string[] | null {
  const visited = new Set<string>([selfUpper]);
  let cursor: string | null = targetUpper;
  while (cursor !== null) {
    if (visited.has(cursor)) {
      return [...visited, cursor];
    }
    visited.add(cursor);
    const nextTask = liveById.get(cursor);
    if (nextTask?.status.toLowerCase() !== 'merged') {
      return null;
    }
    const nextTarget = nextTask.mergedInto?.trim() ?? '';
    cursor = nextTarget.length > 0 ? nextTarget.toUpperCase() : null;
  }
  return null;
}

/**
 * Structural problems on live `Merged` tasks: missing/empty `merged_into:`,
 * self-merge, a target card id that does not exist in the live or archived
 * store, or a `merged_into:` cycle among live `Merged` cards.
 */
export function checkMergedTasks(
  liveTasks: readonly TrackerTask[],
  archivedTasks: readonly TrackerTask[] = []
): string[] {
  const knownIds = new Set<string>([...liveTasks, ...archivedTasks].map(t => t.id.toUpperCase()));
  const liveById = new Map<string, TrackerTask>(liveTasks.map(t => [t.id.toUpperCase(), t]));
  const problems: string[] = [];

  for (const task of liveTasks) {
    if (task.status.toLowerCase() !== 'merged') {
      continue;
    }

    const target = task.mergedInto?.trim() ?? '';
    if (target.length === 0) {
      problems.push(
        `${task.file}: Merged task has no 'merged_into:' frontmatter field (expected 'merged_into: TASK-N')`
      );
      continue;
    }

    const targetUpper = target.toUpperCase();
    const selfUpper = task.id.toUpperCase();
    if (targetUpper === selfUpper) {
      problems.push(`${task.file}: Merged task names itself in 'merged_into: ${target}'`);
      continue;
    }

    if (!knownIds.has(targetUpper)) {
      problems.push(
        `${task.file}: Merged task names merged_into '${target}', which does not exist in this backlog`
      );
      continue;
    }

    const cycle = findMergedCycle(selfUpper, targetUpper, liveById);
    if (cycle !== null) {
      problems.push(`${task.file}: Merged task has a 'merged_into:' cycle (${cycle.join(' → ')})`);
    }
  }

  return problems;
}
