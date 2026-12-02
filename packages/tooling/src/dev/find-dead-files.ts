/**
 * Dead File Finder
 *
 * Detects production files that are only referenced by their own colocated
 * tests — dead code that `pnpm knip` misses because test file imports
 * count as "usage."
 *
 * Two-pass approach:
 * 1. Run `knip --production --include files` for candidate unused files
 * 2. Filter out known false positives (test utils, command submodules)
 * 3. Grep-verify remaining candidates have no non-test importers
 */

import { execFileSync } from 'node:child_process';
import { basename } from 'node:path';

/** Patterns to exclude from knip output (known false positives) */
const EXCLUDE_PATTERNS = [
  /\/test\//, // Test utility directories
  /\/test-utils/, // Test utility files
  /-test-helpers\.ts$/, // Colocated test helper modules (only imported by sibling .test.ts files)
  /\.mock\.ts$/, // Mock files
  /\/fixtures/, // Test fixtures
  /\/eval\//, // Eval-harness modules (imported by *.eval.test.ts measurement runners, which the importer grep excludes as test files)
  /\/scripts\//, // Standalone scripts
  /\/commands\/[^/]+\/[^/]+\.ts$/, // Command submodules (dynamically loaded)
  /^vitest\./, // Vitest config files
  /^\.[^/]*\.ts$/, // Dotfiles
  // Root-level *.config.ts files (audit.config.ts, prisma.config.ts, etc.) —
  // loaded by tooling via dynamic import or external runners; static analysis
  // can't see those entry points.
  /^[^/]+\.config\.ts$/,
  // Root package.json scripts run this wrapper directly via `tsx`.
  // The gate's `knip --production --include files` invocation reports it as
  // unused without an explicit Knip entry. Remove this exemption when the last
  // root script stops invoking the wrapper.
  /^packages\/tooling\/src\/resource\/exec\.ts$/,
];

/**
 * Parse knip output to extract file paths.
 * Knip pads output with trailing whitespace, so we strip it.
 */
export function parseKnipOutput(output: string): string[] {
  return output
    .split('\n')
    .map(line => line.trim())
    .filter(line => /^\S+\.tsx?$/.test(line));
}

/**
 * Filter out known false-positive patterns from knip results.
 */
export function filterFalsePositives(files: string[]): string[] {
  return files.filter(file => !EXCLUDE_PATTERNS.some(pattern => pattern.test(file)));
}

/**
 * Bound on the importer-verification grep, so a stall degrades instead of
 * hanging the caller. The catch below treats ONLY grep's exit-1 as "no
 * matches": a timeout or any other failure answers "unknown", because "no
 * importers" is what promotes a file onto the dead list.
 */
export const DEAD_FILES_GREP_TIMEOUT_MS = 15_000;

/**
 * Check if a file has any non-test importers using grep.
 * Returns true if the file is imported by at least one non-test file
 * (other than itself).
 *
 * NOTE: Uses basename-only matching, so files sharing a basename
 * (e.g., multiple `types.ts` or `config.ts`) can mask each other.
 * This is acceptable for an advisory tool — the output message
 * already warns users to verify before deleting.
 */
export function hasNonTestImporters(filePath: string, searchDirs: string[]): boolean {
  const name = basename(filePath.replace(/\.tsx?$/, ''));

  try {
    const result = execFileSync(
      'grep',
      [
        '-rl',
        '--include=*.ts',
        '--exclude=*.test.ts',
        '--exclude=*.spec.ts',
        `/${name}\\.js['"]`,
        ...searchDirs,
      ],
      {
        encoding: 'utf-8',
        stdio: ['pipe', 'pipe', 'pipe'],
        timeout: DEAD_FILES_GREP_TIMEOUT_MS,
      }
    );

    // Filter out the file itself from results
    const importers = result
      .split('\n')
      .map(line => line.trim())
      .filter(line => line.length > 0 && line !== filePath);

    return importers.length > 0;
  } catch (error) {
    // Only grep's exit 1 actually means "no matches". Exit 2 (unreadable dir,
    // bad pattern), a timeout kill, or a spawn failure all mean "we did not
    // find out" — and here the two answers are not equally safe, because a
    // wrong `false` promotes a live file onto the dead-file list. Anything
    // that is not a definite no-match answers `true`, so an unknown never
    // becomes a deletion candidate.
    const status = (error as { status?: unknown }).status;
    return status !== 1;
  }
}

export interface FindDeadFilesResult {
  /** Files confirmed as dead (no non-test importers) */
  deadFiles: string[];
  /** Total files reported by knip */
  totalKnipHits: number;
  /** Files filtered as known false positives */
  filteredCount: number;
}

/**
 * Find dead production files in the codebase.
 */
export function findDeadFiles(): FindDeadFilesResult {
  // Run knip in production mode
  let knipOutput: string;
  try {
    // Deliberately unbounded: a full-repo knip pass legitimately runs for
    // minutes, so a short timeout would turn this working gate flaky.
    knipOutput = execFileSync('pnpm', ['knip', '--production', '--include', 'files'], {
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (error: unknown) {
    // knip exits non-zero when it finds unused files
    const err = error as { stdout?: string; stderr?: string };
    knipOutput = (err.stdout ?? '') + (err.stderr ?? '');
  }

  const allFiles = parseKnipOutput(knipOutput);
  const candidates = filterFalsePositives(allFiles);
  const filteredCount = allFiles.length - candidates.length;

  // Second pass: verify each candidate has no non-test importers
  const searchDirs = ['services/', 'packages/'];
  const deadFiles = candidates.filter(file => !hasNonTestImporters(file, searchDirs));

  return { deadFiles, totalKnipHits: allFiles.length, filteredCount };
}

/**
 * Run dead file detection and print results.
 */
export function runFindDeadFiles(): void {
  const { deadFiles, totalKnipHits, filteredCount } = findDeadFiles();

  if (deadFiles.length === 0) {
    if (totalKnipHits === 0) {
      console.log('✅ No unused files detected.');
    } else {
      console.log(
        `✅ No dead files found (${totalKnipHits} knip hits, ${filteredCount} filtered as false positives).`
      );
    }
    return;
  }

  console.log(`⚠️  Found ${deadFiles.length} potentially dead file(s):\n`);
  for (const file of deadFiles) {
    console.log(`  ${file}`);
  }
  console.log('\nVerify each file: check git log and grep for dynamic imports before deleting.');
  console.log(
    'Note: basename-only matching may miss dead files that share names with live ones (e.g., config.ts, types.ts).'
  );
  process.exitCode = 1;
}
