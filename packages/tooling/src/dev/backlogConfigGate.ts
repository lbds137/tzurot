/**
 * Backlog.md config gate
 *
 * Structural check on `backlog.config.yml`: four keys must hold specific
 * values or the tracker CLI's task-id allocator silently hands out an id
 * another branch already claimed.
 *
 * Runtime-verified on the pinned backlog.md v1.57.4: with these keys on, task
 * ids held by sibling local branches, fetched remote branches and the archive
 * are skipped (positive control); with `check_active_branches: false` the CLI
 * re-issued a sibling branch's id (negative control). A future CLI version
 * could change this behaviour, so re-probe on a major backlog.md bump.
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse as parseYaml } from 'yaml';

const CONFIG_FILE = 'backlog.config.yml';

interface RequiredValue {
  readonly key: string;
  readonly value: boolean;
  /** Why this key must hold this value — one per key, because they differ. */
  readonly reason: string;
}

/** Shared by the three keys that gate the branch-awareness path. */
const BRANCH_AWARENESS_REASON = 'a wrong value re-issues a task id another branch already claimed';

/**
 * Three keys turn on the branch-awareness path described above; the fourth is
 * unrelated to it and carries its own reason, so the reasons are per-key
 * rather than one shared sentence.
 */
const REQUIRED_VALUES: readonly RequiredValue[] = [
  { key: 'filesystem_only', value: false, reason: BRANCH_AWARENESS_REASON },
  { key: 'check_active_branches', value: true, reason: BRANCH_AWARENESS_REASON },
  { key: 'remote_operations', value: true, reason: BRANCH_AWARENESS_REASON },
  {
    key: 'auto_commit',
    value: false,
    reason: "this repo's workflow owns its commits; the tracker CLI must not make them",
  },
];

/**
 * Structural problems in `backlog.config.yml`: missing file, unparseable
 * YAML, or one of the four required keys holding the wrong value.
 */
export function checkBacklogConfig(rootDir: string = process.cwd()): string[] {
  const configPath = join(rootDir, CONFIG_FILE);
  if (!existsSync(configPath)) {
    return [`${CONFIG_FILE} not found — the tracker CLI cannot run without it`];
  }

  // Read and parse are separate try blocks so the message names which one
  // failed: an unreadable file (permissions, a dangling symlink, a race with a
  // rewrite) and malformed YAML need different fixes, and one shared catch
  // reported both as a parse failure.
  let raw: string;
  try {
    raw = readFileSync(configPath, 'utf-8');
  } catch {
    return [`${CONFIG_FILE} could not be read`];
  }

  let parsed: unknown;
  try {
    parsed = parseYaml(raw);
  } catch {
    return [`${CONFIG_FILE} could not be parsed as YAML`];
  }

  if (typeof parsed !== 'object' || parsed === null) {
    return [`${CONFIG_FILE} did not parse to a YAML mapping`];
  }
  const config = parsed as Record<string, unknown>;

  return REQUIRED_VALUES.filter(({ key, value }) => config[key] !== value).map(
    ({ key, value, reason }) =>
      `${CONFIG_FILE}: '${key}' must be ${String(value)} ` +
      `(currently ${JSON.stringify(config[key])}) — ${reason}`
  );
}
