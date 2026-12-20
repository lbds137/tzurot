/**
 * Bump Version
 *
 * Bump version across all package.json files in the monorepo.
 * Ported from scripts/utils/bump-version.sh
 */

import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import chalk from 'chalk';
import { ALLOW_STALE_CURRENT_FLAG, checkCurrentMdReset } from './current-md-gate.js';

/** Semver with optional pre-release pattern */
const SEMVER_REGEX = /^[0-9]+\.[0-9]+\.[0-9]+(-[a-zA-Z0-9.]+)?$/;

/**
 * Directories to exclude from search. `.claude` holds agent worktrees, which
 * are full checkouts — walking it would rewrite every manifest a second time.
 */
const EXCLUDED_DIRS = new Set([
  'node_modules',
  '.pnpm-store',
  'tzurot-legacy',
  '.git',
  'dist',
  '.claude',
]);

interface BumpVersionOptions {
  dryRun?: boolean;
  /** Skip the CURRENT.md-reset gate for a deliberate exceptional flow. */
  allowStaleCurrent?: boolean;
}

interface BumpResult {
  file: string;
  oldVersion: string;
  newVersion: string;
  status: 'updated' | 'skipped' | 'no-version';
}

/**
 * Find all package.json files recursively, excluding certain directories
 */
function findPackageJsonFiles(dir: string): string[] {
  const files: string[] = [];

  const entries = readdirSync(dir, { withFileTypes: true });

  for (const entry of entries) {
    if (EXCLUDED_DIRS.has(entry.name)) {
      continue;
    }

    const fullPath = join(dir, entry.name);

    if (entry.isDirectory()) {
      files.push(...findPackageJsonFiles(fullPath));
    } else if (entry.name === 'package.json' && entry.isFile()) {
      files.push(fullPath);
    }
  }

  return files.sort();
}

/**
 * Return sorted POSIX-normalized relative paths of every `package.json` under
 * `rootDir` that carries a non-empty string `version` field. Uses the same
 * recursive discovery and directory exclusions as `bumpVersion`. Unreadable
 * or malformed manifests are skipped without throwing.
 */
export function listVersionedPackageJsonPaths(rootDir: string): string[] {
  const versioned: string[] = [];

  for (const file of findPackageJsonFiles(rootDir)) {
    try {
      const content = readFileSync(file, 'utf-8');
      const pkg = JSON.parse(content) as unknown;
      if (
        pkg !== null &&
        typeof pkg === 'object' &&
        'version' in pkg &&
        typeof (pkg as { version?: unknown }).version === 'string' &&
        (pkg as { version: string }).version.length > 0
      ) {
        versioned.push(relative(rootDir, file).split(sep).join('/'));
      }
    } catch {
      // Skip unreadable or malformed manifests rather than aborting discovery.
    }
  }

  return versioned.sort();
}

/**
 * Run the CURRENT.md reset gate, reporting and marking failure. Returns whether
 * the bump may proceed.
 */
function enforceCurrentMdReset(rootDir: string, allowStaleCurrent: boolean): boolean {
  if (allowStaleCurrent) {
    return true;
  }
  const verdict = checkCurrentMdReset(rootDir);
  if (verdict.ok) {
    return true;
  }
  console.error(chalk.red(`Error: ${verdict.reason}`));
  console.error(chalk.dim(`Bypass with ${ALLOW_STALE_CURRENT_FLAG} if that is intended.`));
  process.exitCode = 1;
  return false;
}

/**
 * Bump version in all package.json files
 */
// eslint-disable-next-line sonarjs/cognitive-complexity -- CLI orchestrator: validation → file discovery → JSON parsing → version replacement → confirmation → write
export async function bumpVersion(
  newVersion: string,
  options: BumpVersionOptions = {}
): Promise<void> {
  const { dryRun = false, allowStaleCurrent = false } = options;

  // Validate version format
  if (!SEMVER_REGEX.test(newVersion)) {
    console.error(chalk.red(`Error: Invalid version format '${newVersion}'`));
    console.error(
      chalk.dim('Expected format: X.Y.Z or X.Y.Z-prerelease (e.g., 3.0.0 or 3.0.0-beta.31)')
    );
    process.exitCode = 1;
    return;
  }

  // Find project root (where we're running from)
  const rootDir = process.cwd();

  // The bump is where the PREVIOUS release's close-out is still checkable — see
  // current-md-gate.ts. Runs before file discovery so a refusal writes nothing,
  // and in dry-run too: a preview that hides the refusal would report the bump
  // as clear when it is not.
  if (!enforceCurrentMdReset(rootDir, allowStaleCurrent)) {
    return;
  }

  // Find all package.json files
  const packageFiles = findPackageJsonFiles(rootDir);

  if (packageFiles.length === 0) {
    console.error(chalk.yellow('No package.json files found'));
    return;
  }

  console.log(chalk.cyan(`${dryRun ? '[DRY RUN] ' : ''}Bumping version to ${newVersion} in:`));
  console.log('');

  const results: BumpResult[] = [];

  for (const file of packageFiles) {
    const relativePath = relative(rootDir, file);

    try {
      const content = readFileSync(file, 'utf-8');
      const pkg = JSON.parse(content) as { version?: string };

      if (!pkg.version) {
        console.log(chalk.dim(`  ${relativePath}: no version field (skipped)`));
        results.push({ file: relativePath, oldVersion: '', newVersion, status: 'no-version' });
        continue;
      }

      if (pkg.version === newVersion) {
        console.log(chalk.dim(`  ${relativePath}: already at ${newVersion} (skipped)`));
        results.push({
          file: relativePath,
          oldVersion: pkg.version,
          newVersion,
          status: 'skipped',
        });
        continue;
      }

      const oldVersion = pkg.version;

      if (!dryRun) {
        // Update version using JSON parse/stringify for safety
        // This avoids regex edge cases with unusual formatting
        const parsed = JSON.parse(content) as Record<string, unknown>;
        parsed.version = newVersion;
        // Preserve 2-space indentation standard in this project
        const updatedContent = JSON.stringify(parsed, null, 2) + '\n';
        writeFileSync(file, updatedContent);
      }

      console.log(chalk.green(`  ${relativePath}: ${oldVersion} -> ${newVersion}`));
      results.push({ file: relativePath, oldVersion, newVersion, status: 'updated' });
    } catch (error) {
      console.error(chalk.red(`  ${relativePath}: failed to process`));
      console.error(chalk.dim(`    ${error instanceof Error ? error.message : String(error)}`));
    }
  }

  console.log('');

  const updated = results.filter(r => r.status === 'updated');
  if (updated.length > 0) {
    console.log(
      chalk.green(`${dryRun ? 'Would update' : 'Updated'} ${updated.length} package.json file(s)`)
    );
    console.log('');
    console.log(chalk.dim('Next steps:'));
    console.log(chalk.dim('  1. Review changes: git diff'));
    console.log(chalk.dim(`  2. Commit: git commit -am "chore: bump version to ${newVersion}"`));
  } else {
    console.log(chalk.yellow('No files needed updating'));
  }
}
