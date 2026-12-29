/**
 * Guard: pnpm-lock.yaml must contain no duplicate mapping keys or YAML parse errors.
 *
 * Rebase-merging two Dependabot group PRs back-to-back can combine their
 * lockfile edits textually and leave a duplicated key (e.g. under `snapshots:`).
 * Each PR can pass CI against its own base while the combined `develop` tree
 * fails every job at `pnpm install --frozen-lockfile` with
 * `ERR_PNPM_BROKEN_LOCKFILE`.
 *
 * This is a binary sync-check (like guard:duplicate-exports and
 * guard:build-scripts), NOT an audit-class tool: no threshold, no WHY.md, no
 * --summary.
 */
import { readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { parseDocument } from 'yaml';

export interface LockfileKeyFinding {
  code: string;
  message: string;
  line: number | null;
  column: number | null;
}

export interface CheckLockfileKeysOptions {
  rootDir?: string;
  lockfilePath?: string;
}

/**
 * Parse a pnpm-lock.yaml string with `uniqueKeys: true` and return every YAML
 * parse error (including duplicate mapping keys).
 */
export function findLockfileKeyViolations(content: string): LockfileKeyFinding[] {
  if (content.trim().length === 0) {
    return [
      {
        code: 'EMPTY_LOCKFILE',
        message: 'pnpm-lock.yaml is empty',
        line: null,
        column: null,
      },
    ];
  }

  const doc = parseDocument(content, { uniqueKeys: true });
  return doc.errors.map(error => {
    const start = error.linePos?.[0];
    return {
      code: error.code,
      message: error.message,
      line: start?.line ?? null,
      column: start?.col ?? null,
    };
  });
}

function formatLocation(finding: LockfileKeyFinding): string {
  if (finding.line === null) return 'unknown location';
  if (finding.column === null) return `line ${finding.line}`;
  return `line ${finding.line}:${finding.column}`;
}

export function checkLockfileKeys(options: CheckLockfileKeysOptions = {}): void {
  const rootDir = options.rootDir ?? process.cwd();
  const targetPath = options.lockfilePath ?? join(rootDir, 'pnpm-lock.yaml');
  const displayPath = relative(rootDir, targetPath) || targetPath;

  let content: string;
  try {
    content = readFileSync(targetPath, 'utf-8');
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`❌ Failed to read ${displayPath}: ${message}`);
    process.exitCode = 1;
    return;
  }

  const findings = findLockfileKeyViolations(content);
  if (findings.length === 0) {
    console.log('✓ pnpm-lock.yaml has no duplicate mapping keys or YAML parse errors.');
    return;
  }

  console.error(
    `❌ Found ${findings.length} duplicate mapping key or YAML parse error${findings.length === 1 ? '' : 's'} in ${displayPath}:`
  );
  for (const finding of findings) {
    const firstLine = finding.message.split('\n')[0] ?? finding.message;
    console.error(`  [${finding.code}] ${formatLocation(finding)}: ${firstLine}`);
  }
  console.error(
    '\nFix: remove the duplicate entry (keep the non-optional entry if one is optional) or regenerate with `pnpm install --lockfile-only`, then verify with `pnpm install --frozen-lockfile`.'
  );
  process.exitCode = 1;
}
