/**
 * Freshness check for the jscpd report that the CPD ratchet judges.
 *
 * `cpd:check` / `cpd:filtered` / `cpd:update-baseline` read
 * `reports/jscpd/jscpd-report.json`; without this check a bare run after a
 * source edit silently re-judges the pre-edit scan. The check compares file
 * mtimes against the report's own mtime over the report's scan scope
 * (`statistics.formats.typescript.sources`, keyed by absolute path), plus any
 * git-listed in-scope file the scan never saw.
 *
 * Deliberately separate from `loadJscpdReport`: `audits/health-extras.ts`
 * reads the report stale-ok through it.
 */

import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import chalk from 'chalk';
import { matchesGlob, relative, resolve } from 'node:path';
import { JSCPD_REPORT_PATH } from './postFilter.js';

/** Minimal structural view of the jscpd report: only the scan scope. Every
 *  level is optional so a report lacking `statistics` is treated as empty. */
export interface FreshnessReport {
  statistics?: {
    formats?: {
      typescript?: { sources?: Record<string, unknown> };
    };
  };
}

export interface FreshnessDeps {
  /** mtime in ms, or undefined when the file is missing. */
  statMtimeMs(path: string): number | undefined;
  /** Absolute paths of git-listed .ts files that jscpd would scan. */
  listScopeCandidates(): string[];
}

export interface FreshnessResult {
  fresh: boolean;
  /** Files modified (or newly added) after the report was written. */
  staleFiles: string[];
  /** Files the report scanned that no longer exist. */
  missingFiles: string[];
}

export function checkReportFreshness(
  report: FreshnessReport,
  reportMtimeMs: number,
  deps: FreshnessDeps
): FreshnessResult {
  const sources = Object.keys(report.statistics?.formats?.typescript?.sources ?? {});
  const known = new Set(sources);
  const staleFiles: string[] = [];
  const missingFiles: string[] = [];

  for (const file of sources) {
    const mtime = deps.statMtimeMs(file);
    if (mtime === undefined) {
      missingFiles.push(file);
    } else if (mtime > reportMtimeMs) {
      staleFiles.push(file);
    }
  }

  for (const file of deps.listScopeCandidates()) {
    if (known.has(file)) continue;
    const mtime = deps.statMtimeMs(file);
    if (mtime !== undefined && mtime > reportMtimeMs) {
      staleFiles.push(file);
    }
  }

  return { fresh: staleFiles.length === 0 && missingFiles.length === 0, staleFiles, missingFiles };
}

/** Keep `.ts` paths that jscpd would scan: drop any matching an `ignore` glob.
 *  Paths are repo-relative (the globs in `.jscpd.json` are root-relative). */
export function filterScopeCandidates(relativePaths: string[], ignoreGlobs: string[]): string[] {
  return relativePaths.filter(
    p => p.endsWith('.ts') && !ignoreGlobs.some(glob => matchesGlob(p, glob))
  );
}

function readIgnoreGlobs(repoRoot: string): string[] {
  const parsed: unknown = JSON.parse(readFileSync(resolve(repoRoot, '.jscpd.json'), 'utf-8'));
  const ignore = (parsed as { ignore?: unknown }).ignore;
  return Array.isArray(ignore) ? ignore.filter((g): g is string => typeof g === 'string') : [];
}

/** Real dependencies. `listScopeCandidates` fails open (returns []) when git
 *  or `.jscpd.json` is unavailable: new-file detection is skipped, but the
 *  sources-based checks still run. */
export function createDefaultFreshnessDeps(repoRoot: string): FreshnessDeps {
  return {
    statMtimeMs: p => statSync(p, { throwIfNoEntry: false })?.mtimeMs,
    listScopeCandidates: () => {
      try {
        const out = execFileSync(
          'git',
          [
            'ls-files',
            '-z',
            '--cached',
            '--others',
            '--exclude-standard',
            '--',
            'services',
            'packages',
          ],
          {
            cwd: repoRoot,
            encoding: 'utf-8',
            maxBuffer: 64 * 1024 * 1024,
            stdio: ['ignore', 'pipe', 'ignore'],
          }
        );
        const rel = out.split('\0').filter(p => p.length > 0);
        return filterScopeCandidates(rel, readIgnoreGlobs(repoRoot)).map(p => resolve(repoRoot, p));
      } catch {
        return [];
      }
    },
  };
}

/** Repo-relative display path. */
export function displayPath(file: string, repoRoot: string): string {
  return relative(repoRoot, file);
}

const MAX_LISTED = 5;

/** Command-boundary wrapper: exits 1 when the report is stale, unless
 *  `allowStale` (then a yellow warning and carry on). Reads the report file's
 *  mtime from `JSCPD_REPORT_PATH`. */
export function assertReportFresh(
  report: FreshnessReport,
  allowStale: boolean,
  repoRoot: string = process.cwd(),
  deps: FreshnessDeps = createDefaultFreshnessDeps(repoRoot)
): void {
  const reportMtime = statSync(resolve(repoRoot, JSCPD_REPORT_PATH)).mtimeMs;
  const result = checkReportFreshness(report, reportMtime, deps);
  if (result.fresh) return;
  const message = 'jscpd report is older than the tree it judges — run `pnpm cpd` first.';
  if (allowStale) {
    console.warn(chalk.yellow(`${message} (--allow-stale: judging it anyway)`));
    return;
  }
  console.error(chalk.red(message));
  const lines = [
    ...result.staleFiles.map(f => displayPath(f, repoRoot)),
    ...result.missingFiles.map(f => `${displayPath(f, repoRoot)} (deleted)`),
  ];
  for (const line of lines.slice(0, MAX_LISTED)) console.error(chalk.dim(`  ${line}`));
  if (lines.length > MAX_LISTED) {
    console.error(chalk.dim(`  … and ${lines.length - MAX_LISTED} more`));
  }
  process.exit(1);
}
