/**
 * Ship-inventory: enumerate PRs merged since the previous release tag and
 * classify each as runtime or non-runtime.
 *
 * Reuses the same enumeration path as `release:draft-notes`
 * (`discoverPrevTag` / `tagTimestamp` / `listMergedPrsSince`) so this
 * command can never disagree with the draft-notes PR list — a second,
 * independently-maintained `gh pr list` query is exactly the defect class
 * this command exists to replace (a hand-rolled tag-date window
 * double-counted already-shipped PRs in a live release).
 *
 * Classification follows `.claude/rules/10-working-posture.md` § Ship in
 * bounded units: runtime is everything EXCEPT changes confined to the
 * tooling/test-support packages, `.claude/`, `docs/`, `planning/`, `backlog/`,
 * `tracker/`, `.github/`, and root markdown files. A PR counts as
 * `runtime` the moment ANY changed file falls outside those exclusions.
 */

import chalk from 'chalk';
import {
  discoverPrevTag,
  tagTimestamp,
  listMergedPrsSince,
  listRangeChangedFiles,
  listTrackedVersionedPackageJsonPaths,
  DEFAULT_BASE_BRANCH,
} from './github-prs.js';
import type { MergedPr } from './notes-format.js';

export interface RangeOptions {
  /** Previous release tag to diff against. Auto-discovered via `git describe` if omitted. */
  from?: string;
  /** Base branch to query for merged PRs. Defaults to `develop`. */
  base?: string;
}

/**
 * Directory prefixes whose changes never count as "runtime" — tooling,
 * test-support packages, and every documentation/backlog surface. Matched
 * as a path prefix, so `packages/tooling/src/foo.ts` and
 * `packages/tooling/README.md` both match `packages/tooling/`.
 */
const NON_RUNTIME_PREFIXES = [
  'packages/tooling/',
  'packages/test-utils/',
  'packages/test-factories/',
  '.claude/',
  'docs/',
  // A range can hold commits from before or after a move, so every place stays.
  'planning/',
  'backlog/',
  'tracker/',
  '.github/',
  '.husky/',
];

/**
 * A file is non-runtime if it falls under one of `NON_RUNTIME_PREFIXES`,
 * or is a root-level markdown file (`CURRENT.md`,
 * `README.md`, ...). Everything else — including root `package.json` /
 * `pnpm-lock.yaml`, which affect every deployed service's build — counts
 * as runtime.
 */
export function isNonRuntimeFile(path: string): boolean {
  if (NON_RUNTIME_PREFIXES.some(prefix => path.startsWith(prefix))) {
    return true;
  }
  // Root-level file: no `/` in the path at all.
  return !path.includes('/') && path.endsWith('.md');
}

/**
 * `gh pr list --json files` truncates the per-PR file list (observed cap:
 * a 166-file PR returned exactly 100 entries). At or past the cap the
 * unseen files could be runtime, so classification fails toward `runtime`
 * — the conservative direction for a release-cadence trigger.
 *
 * The cap is EMPIRICAL, from a single probe, and only the at-or-past case is
 * safe. If gh ever LOWERS its truncation point, lists shorter than 100 become
 * truncated too and this check stops firing on them — they would classify
 * `non-runtime` on a partial view, the one direction that under-counts the
 * cut trigger. A raised cap is harmless. Re-probe with a known-large PR if
 * the runtime count ever looks implausibly low.
 */
const GH_FILES_LIST_CAP = 100;

/**
 * Classify a PR as `runtime` if ANY changed file falls outside the
 * non-runtime exclusions (or the truncated files list may hide one),
 * `non-runtime` if ALL of them are excluded (or the PR touched no files
 * at all — vacuously true).
 */
export function classifyPr(files: string[] | undefined): 'runtime' | 'non-runtime' {
  const changed = files ?? [];
  // A merged PR with NO reported files is anomalous (a gh hiccup or an empty
  // commit) — the same incomplete-data class as the truncation cap, so it
  // fails the same conservative direction rather than vacuously dropping out
  // of the runtime count.
  if (changed.length === 0 || changed.length >= GH_FILES_LIST_CAP) {
    return 'runtime';
  }
  return changed.every(isNonRuntimeFile) ? 'non-runtime' : 'runtime';
}

export interface RangeReportOptions {
  fromTag: string;
  fromTimestamp: string;
  base: string;
  /**
   * Files in the whole-range diff. Optional because the report stays useful
   * without it — an unavailable git call degrades to omitting the diff-size
   * line rather than failing the command.
   */
  changedFiles?: number;
  /**
   * Untouched versioned `package.json` files that the upcoming `release:bump`
   * commit will add to the release PR diff. Folded into the projected diff size
   * and the review-capacity backstop when `changedFiles` is measured.
   */
  pendingBumpFiles?: number;
}

/** Threshold at which the trailer suggests proposing a release cut. */
const RUNTIME_CUT_THRESHOLD = 10;

/**
 * GitHub stops rendering a diff past this many files, documented under
 * "Repository limits". Past it the release PR's Files-changed tab is
 * unreadable and the review action cannot see the whole change.
 */
const GITHUB_DIFF_FILE_CEILING = 300;

/**
 * Advisory threshold for REVIEW capacity, a different axis from the runtime
 * count above.
 *
 * The runtime count measures prod RISK, so a tooling- or docs-only batch adds
 * nothing to it. But the release reviewer reads the whole diff regardless of
 * which side of that line a file sits on — a range can be 60% non-runtime by
 * PR count and still put every one of those files in front of the review. The
 * two triggers answer different questions and neither substitutes for the
 * other.
 *
 * Set below the hard ceiling rather than at it: observed ranges run ~170
 * files, so crossing this leaves roughly one more typical range of headroom
 * to act in before GitHub itself stops rendering.
 */
const REVIEW_CAPACITY_FILE_ADVISORY = 250;

/** Exit code `release:range` sets when a cut backstop is crossed — close the train. */
export const RELEASE_RANGE_EXIT_OVER_THRESHOLD = 3;

/** The cut-backstop verdict for a merged-PR range, and the exit code it maps to. */
export interface RangeCutSignal {
  /** The classified runtime-PR count the `overRuntime` flag derives from. */
  runtimeCount: number;
  /** Runtime-PR count at or past `RUNTIME_CUT_THRESHOLD`. */
  overRuntime: boolean;
  /** Projected diff size (`changedFiles + pendingBumpFiles`) at or past `REVIEW_CAPACITY_FILE_ADVISORY`; false when `changedFiles` is unmeasured. */
  overFiles: boolean;
  /** `RELEASE_RANGE_EXIT_OVER_THRESHOLD` when either flag is true, else 0. */
  exit: 0 | typeof RELEASE_RANGE_EXIT_OVER_THRESHOLD;
}

/**
 * The machine-readable cut signal behind the report's advisory lines. Pure —
 * takes the already-fetched PR list so it's testable without mocking
 * child_process. The single site computing both threshold comparisons:
 * formatRangeReport consumes this function's flags for its advisory lines,
 * so print and exit share one comparison site. When `changedFiles` is
 * measured, `pendingBumpFiles` (default 0) is added to form the projected diff
 * size compared against `REVIEW_CAPACITY_FILE_ADVISORY`. An unmeasured diff
 * (`changedFiles === undefined`) SKIPS the file check (`overFiles` false) even
 * if `pendingBumpFiles` is positive — it is not a pass; the runtime check
 * still applies on its own.
 *
 * Exit contract: exit 3 = a cut backstop is crossed and the release train
 * must close (`/tzurot-git-workflow` § Release Procedure step 3); exit 0 =
 * under both backstops (or unmeasured file count with the runtime count
 * low). Exit 1 = an uncaught error or a usage error, per cli.ts's dispatch.
 */
export function rangeCutSignal(
  prs: MergedPr[],
  changedFiles?: number,
  pendingBumpFiles?: number
): RangeCutSignal {
  const runtimeCount = prs.filter(pr => classifyPr(pr.files) === 'runtime').length;
  const overRuntime = runtimeCount >= RUNTIME_CUT_THRESHOLD;
  const projectedFiles =
    changedFiles === undefined ? undefined : changedFiles + (pendingBumpFiles ?? 0);
  const overFiles = projectedFiles !== undefined && projectedFiles >= REVIEW_CAPACITY_FILE_ADVISORY;
  return {
    runtimeCount,
    overRuntime,
    overFiles,
    exit: overRuntime || overFiles ? RELEASE_RANGE_EXIT_OVER_THRESHOLD : 0,
  };
}

/**
 * Render the deterministic ship-inventory report. Pure function — takes
 * the already-fetched PR list so it's testable without mocking
 * child_process (mirrors `notes-format.ts`'s split from `github-prs.ts`).
 *
 * It computes the cut signal itself via `rangeCutSignal`, from `prs`,
 * `options.changedFiles`, and `options.pendingBumpFiles`, and returns
 * `{ report, signal }`; the caller maps `signal.exit` to the process exit
 * code. Computing both from ONE call means the Total line, the advisory flags
 * and the exit code cannot be handed a signal inconsistent with
 * `prs`/`options.changedFiles`/`options.pendingBumpFiles`. The per-PR
 * `[runtime]`/`[non-runtime]` tags keep their own `classifyPr` pass over the
 * same list.
 *
 * Sorts by `mergedAt` ascending itself (rather than trusting the caller to
 * have pre-sorted) so the "ordered by mergedAt ascending" output guarantee
 * holds regardless of what order the PR list arrives in.
 */
export function formatRangeReport(
  prs: MergedPr[],
  options: RangeReportOptions
): { report: string; signal: RangeCutSignal } {
  const signal = rangeCutSignal(prs, options.changedFiles, options.pendingBumpFiles);
  const lines: string[] = [];

  lines.push(`Range: ${options.fromTag} (${options.fromTimestamp}) → ${options.base}`);
  lines.push('');

  const sorted = [...prs].sort(
    (a, b) => new Date(a.mergedAt).getTime() - new Date(b.mergedAt).getTime()
  );

  for (const pr of sorted) {
    const classification = classifyPr(pr.files);
    const date = pr.mergedAt.slice(0, 10);
    lines.push(`#${pr.number}  ${date}  [${classification}]  ${pr.title}`);
  }

  const nonRuntimeCount = prs.length - signal.runtimeCount;
  lines.push('');
  const prNoun = prs.length === 1 ? 'PR' : 'PRs';
  lines.push(
    `Total: ${prs.length} ${prNoun} — ${signal.runtimeCount} runtime, ${nonRuntimeCount} non-runtime`
  );

  if (options.changedFiles !== undefined) {
    const pendingBumpFiles = options.pendingBumpFiles ?? 0;
    if (pendingBumpFiles > 0) {
      const projectedFiles = options.changedFiles + pendingBumpFiles;
      lines.push(
        `Diff size: ${options.changedFiles} files changed (+${pendingBumpFiles} version-bump = ${projectedFiles} projected; GitHub stops rendering a diff at ${GITHUB_DIFF_FILE_CEILING}).`
      );
    } else {
      lines.push(
        `Diff size: ${options.changedFiles} files changed (GitHub stops rendering a diff at ${GITHUB_DIFF_FILE_CEILING}).`
      );
    }
  }

  if (signal.overRuntime) {
    lines.push(
      `Runtime count at release-cadence threshold (~${RUNTIME_CUT_THRESHOLD}) — consider proposing a cut (.claude/rules/10-working-posture.md § Ship in bounded units).`
    );
  }

  if (signal.overFiles) {
    lines.push(
      `Diff size at review-capacity threshold (~${REVIEW_CAPACITY_FILE_ADVISORY} files) — consider proposing a cut even if the runtime count is low; the release reviewer reads non-runtime files too (.claude/rules/10-working-posture.md § Ship in bounded units).`
    );
  }

  return { report: lines.join('\n'), signal };
}

/**
 * Fetch the merged-PR range via the shared `github-prs.ts` helpers and
 * print the ship-inventory report to stdout.
 *
 * Exit contract: sets `process.exitCode` to
 * `RELEASE_RANGE_EXIT_OVER_THRESHOLD` (3) when either cut backstop is
 * crossed — the machine-readable close-the-train flag. `process.exitCode`
 * is used rather than `process.exit()` so the process exits naturally and
 * pending stdout writes (the report included) drain; `process.exit()`
 * risks truncating pending output (per the Node docs) — the
 * bump-version.ts precedent. The exit-code values themselves (what 3 / 0 /
 * 1 each mean): see the exit contract on `rangeCutSignal`.
 */
export function releaseRange(options: RangeOptions): void {
  const fromTag = options.from ?? discoverPrevTag();
  const fromTimestamp = tagTimestamp(fromTag);
  const base = options.base ?? DEFAULT_BASE_BRANCH;
  const prs = listMergedPrsSince(fromTimestamp, base);

  if (prs.length === 0) {
    process.stderr.write(chalk.yellow(`No PRs merged since ${fromTag} (${fromTimestamp}).\n`));
  }

  const changedFilePaths = listRangeChangedFiles(fromTag, base);
  let changedFiles: number | undefined;
  let pendingBumpFiles: number | undefined;
  if (changedFilePaths === undefined) {
    // Say so rather than just omitting the line. A missing advisory reads
    // identically to a passing one, and this check exists precisely because a
    // threshold nobody computes is a threshold nobody applies.
    process.stderr.write(
      chalk.yellow(
        `Could not measure the diff size for ${fromTag}..origin/${base} — the fetch failed or timed out, the tag is missing, origin/${base} does not exist (check --base), or this is a shallow clone. The review-capacity check was SKIPPED, not passed.\n`
      )
    );
  } else {
    changedFiles = changedFilePaths.length;
    const versionedPackages = listTrackedVersionedPackageJsonPaths(base);
    if (versionedPackages === undefined) {
      process.stderr.write(
        chalk.yellow(
          `Could not list tracked versioned package.json files on origin/${base} — the version-bump projection was SKIPPED; diff size reflects current range files only.\n`
        )
      );
    } else {
      const changedPathSet = new Set(changedFilePaths);
      pendingBumpFiles = versionedPackages.filter(path => !changedPathSet.has(path)).length;
    }
  }
  const { report, signal } = formatRangeReport(prs, {
    fromTag,
    fromTimestamp,
    base,
    changedFiles,
    pendingBumpFiles,
  });
  process.stdout.write(report);
  process.stdout.write('\n');

  if (signal.exit !== 0) {
    process.exitCode = signal.exit;
  }
}
