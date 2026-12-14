/**
 * `gh:runs-for-sha`: the run list for one commit, reported with its evidence.
 *
 * PR monitoring confirms CI dispatch by asking the runs API for the head SHA.
 * That `head_sha` query has returned a PERMANENT false absence (still empty
 * long after the run completed), while `head_branch` returned the same run.
 * A bare empty list therefore proves nothing. This command runs the head_sha
 * query, cross-checks head_branch only when head_sha is empty, and says which
 * of four outcomes it found so an empty result is never read as absence alone.
 */

import { execFileSync } from 'node:child_process';

import chalk from 'chalk';

import { UsageError } from '../utils/errors.js';
import { ghCall, GhApiError } from './ghCall.js';
import { REPO } from './github-api.js';
import { FULL_SHA } from './sha.js';

export const RUNS_FOR_SHA_DEFAULTS = {
  /** Commits pushed less than this long ago get the not-indexed-yet caveat instead of absent-unconfirmed. */
  FRESH_WINDOW_MS: 10 * 60 * 1000,
  /** Bound on each `gh api` lookup, so a hang becomes a GhApiError. */
  FETCH_TIMEOUT_MS: 15_000,
  /**
   * Page size for both runs queries and the activity query. For head_sha, one
   * page is the whole answer for a single SHA. For the head_branch fallback it
   * is the newest 100 runs on the branch, so an older SHA can fall off that
   * window and the result fails safe as absent-unconfirmed. No paging.
   */
  PER_PAGE: 100,
} as const;

/** The fields of a workflow run this command prints or matches on. */
export interface ShaRun {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  head_sha: string;
}

/**
 * An age and the clock that produced it. `push` is when GitHub received the
 * SHA on the branch; `commit` is the committer date, used only when no push
 * time is available.
 */
export interface AgeReading {
  ms: number;
  clock: 'push' | 'commit';
}

/** Inputs to the pure classifier. `undefined` means "not queried" / "unknown". */
export interface RunsEvidence {
  /** The full SHA the runs were queried for. */
  sha: string;
  /** Result of `actions/runs?head_sha=`. */
  shaRuns: ShaRun[];
  /** Result of `actions/runs?head_branch=`, or undefined when no branch was known. */
  branchRuns: ShaRun[] | undefined;
  /** Age of the push (or the commit, if no push time), or undefined when neither is known. */
  age: AgeReading | undefined;
}

export type RunsOutcome =
  | { kind: 'found'; runs: ShaRun[] }
  | { kind: 'index-gap'; runs: ShaRun[] }
  | { kind: 'not-indexed-yet'; age: AgeReading | undefined }
  | { kind: 'absent-unconfirmed'; branchChecked: boolean; age: AgeReading };

/**
 * Pure. Decides what an empty or populated head_sha result means.
 *
 * `index-gap` uses only the branch runs whose head_sha is this SHA: a branch
 * can carry newer commits, and those are not evidence about this one.
 */
export function classifyRuns(evidence: RunsEvidence): RunsOutcome {
  if (evidence.shaRuns.length > 0) {
    return { kind: 'found', runs: evidence.shaRuns };
  }
  const target = evidence.sha.toLowerCase();
  const matching = (evidence.branchRuns ?? []).filter(run => run.head_sha.toLowerCase() === target);
  if (matching.length > 0) {
    return { kind: 'index-gap', runs: matching };
  }
  if (evidence.age === undefined || evidence.age.ms < RUNS_FOR_SHA_DEFAULTS.FRESH_WINDOW_MS) {
    return { kind: 'not-indexed-yet', age: evidence.age };
  }
  return {
    kind: 'absent-unconfirmed',
    branchChecked: evidence.branchRuns !== undefined,
    age: evidence.age,
  };
}

function formatAge(ms: number): string {
  if (ms < 60_000) return `${Math.floor(ms / 1000)}s`;
  return `${Math.floor(ms / 60_000)} min`;
}

/** Names the clock that decided the age, so the reader knows what was measured. */
function describeAge(age: AgeReading): string {
  if (age.clock === 'push') return `pushed ${formatAge(age.ms)} ago`;
  return `committed ${formatAge(age.ms)} ago (push time unavailable)`;
}

function formatRunLines(runs: ShaRun[]): string[] {
  return runs.map(run => `${run.status} ${run.conclusion ?? '-'} ${run.name} ${run.id}`);
}

/**
 * Pure. Renders an outcome as output lines. `found` carries no banner, so a
 * populated result reads exactly like the raw list did.
 */
export function formatRunsOutcome(
  outcome: RunsOutcome,
  context: { sha: string; branch: string | undefined }
): string[] {
  switch (outcome.kind) {
    case 'found':
      return formatRunLines(outcome.runs);
    case 'index-gap':
      return [
        chalk.yellow(
          `⚠️  RUNS_INDEX_GAP: head_sha returned 0 runs for ${context.sha}, but head_branch ` +
            `shows ${outcome.runs.length} run(s) for this SHA. The head_sha index is unreliable ` +
            'right now; these runs are the truth.'
        ),
        ...formatRunLines(outcome.runs),
      ];
    case 'not-indexed-yet': {
      const timing =
        outcome.age === undefined
          ? 'its push and commit times are unknown (the SHA is not in the local git history)'
          : describeAge(outcome.age);
      return [
        chalk.yellow(
          `⚠️  RUNS_NOT_INDEXED_YET: ${timing}, so an empty result is not evidence. ` +
            'Re-query in a minute, and confirm with `gh pr checks <N>`.'
        ),
      ];
    }
    case 'absent-unconfirmed': {
      const branchNote = outcome.branchChecked
        ? ` head_branch was cross-checked against the newest ${RUNS_FOR_SHA_DEFAULTS.PER_PAGE} runs on ${context.branch ?? 'the branch'}.`
        : ' head_branch was not cross-checked (no branch known: detached HEAD or no --branch).';
      return [
        chalk.yellow(
          `⚠️  RUNS_ABSENT_UNCONFIRMED: neither query shows a run for ${context.sha}; ` +
            `${describeAge(outcome.age)}.${branchNote} ` +
            'head_sha has held permanent false absences, so confirm with `gh pr checks <N>` ' +
            'or a run by id via `gh run view <id>` before concluding non-dispatch.'
        ),
      ];
    }
  }
}

/** Runs one runs-API query and returns its `workflow_runs`. */
function fetchRuns(query: string): ShaRun[] {
  const raw = ghCall(
    ['api', `repos/${REPO}/actions/runs?${query}`, '--jq', '.workflow_runs'],
    RUNS_FOR_SHA_DEFAULTS.FETCH_TIMEOUT_MS
  );
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new GhApiError(`unparseable response: ${raw.trim().slice(0, 120)}`);
  }
  if (!Array.isArray(parsed)) {
    throw new GhApiError(`unexpected response (not a run list): ${raw.trim().slice(0, 120)}`);
  }
  return parsed as ShaRun[];
}

/** Query 1: the head_sha index. */
export function fetchShaRuns(sha: string): ShaRun[] {
  return fetchRuns(
    `head_sha=${encodeURIComponent(sha)}&per_page=${RUNS_FOR_SHA_DEFAULTS.PER_PAGE}`
  );
}

/** Query 2: the head_branch index, cross-checked only when query 1 is empty. */
export function fetchBranchRuns(branch: string): ShaRun[] {
  return fetchRuns(
    `head_branch=${encodeURIComponent(branch)}&per_page=${RUNS_FOR_SHA_DEFAULTS.PER_PAGE}`
  );
}

/** Real git and API lookups, injectable so the command body is testable without either. */
export interface RunsForShaDeps {
  headSha: () => string;
  headBranch: () => string;
  /** Push age of `sha` on `branch`, falling back to the commit age when the push time is unknown. */
  pushAgeMs: (sha: string, branch: string | undefined) => AgeReading | undefined;
  fetchSha: (sha: string) => ShaRun[];
  fetchBranch: (branch: string) => ShaRun[];
}

function gitOutput(args: string[]): string {
  return execFileSync('git', args, { encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
}

/** Committer-date age from local git. Undefined when git does not have the SHA. */
function commitAgeFromGit(sha: string): number | undefined {
  try {
    const seconds = Number(gitOutput(['show', '-s', '--format=%ct', sha]));
    return Number.isFinite(seconds) ? Date.now() - seconds * 1000 : undefined;
  } catch {
    return undefined;
  }
}

interface ActivityEntry {
  after: string;
  timestamp: string;
}

function isActivityEntry(value: unknown): value is ActivityEntry {
  if (typeof value !== 'object' || value === null) return false;
  const entry = value as Partial<ActivityEntry>;
  return typeof entry.after === 'string' && typeof entry.timestamp === 'string';
}

/**
 * Push age from the repository activity feed: the first entry whose `after`
 * is this SHA on this branch. Undefined when the feed has no matching entry,
 * is not an array, or the call fails; the caller then falls back to git.
 */
function pushAgeFromActivity(sha: string, branch: string): AgeReading | undefined {
  let raw: string;
  try {
    raw = ghCall(
      [
        'api',
        `repos/${REPO}/activity?ref=${encodeURIComponent(branch)}&per_page=${RUNS_FOR_SHA_DEFAULTS.PER_PAGE}`,
        '--jq',
        '.',
      ],
      RUNS_FOR_SHA_DEFAULTS.FETCH_TIMEOUT_MS
    );
  } catch (error) {
    if (error instanceof GhApiError) return undefined;
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed)) return undefined;
  const entry = parsed.find(
    (candidate): candidate is ActivityEntry =>
      isActivityEntry(candidate) && candidate.after.toLowerCase() === sha
  );
  if (entry === undefined) return undefined;
  const pushedAt = Date.parse(entry.timestamp);
  if (!Number.isFinite(pushedAt)) return undefined;
  return { ms: Date.now() - pushedAt, clock: 'push' };
}

export const defaultRunsForShaDeps: RunsForShaDeps = {
  headSha: () => gitOutput(['rev-parse', 'HEAD']),
  headBranch: () => gitOutput(['rev-parse', '--abbrev-ref', 'HEAD']),
  pushAgeMs: (sha, branch) => {
    if (branch !== undefined) {
      const pushed = pushAgeFromActivity(sha, branch);
      if (pushed !== undefined) return pushed;
    }
    const ms = commitAgeFromGit(sha);
    return ms === undefined ? undefined : { ms, clock: 'commit' };
  },
  fetchSha: fetchShaRuns,
  fetchBranch: fetchBranchRuns,
};

export interface RunsForShaInput {
  sha?: string;
  branch?: string;
}

/**
 * Command body. Exit code is 0 for every outcome (the sentinel carries the
 * signal); a GhApiError prints red and sets exit 1.
 */
export function runRunsForSha(
  input: RunsForShaInput,
  deps: RunsForShaDeps = defaultRunsForShaDeps,
  log: (line: string) => void = console.log
): void {
  const sha = (input.sha ?? deps.headSha()).toLowerCase();
  if (!FULL_SHA.test(sha)) {
    throw new UsageError(
      `--sha must be the full 40-character SHA, got "${sha}" (${sha.length} chars). ` +
        'The runs API matches nothing on an abbreviated SHA. Use `git rev-parse HEAD`.'
    );
  }
  // An explicit --sha names a commit the checkout may not be on, so HEAD's branch
  // is only the right branch to cross-check when HEAD is that commit.
  const branchSource =
    input.branch ??
    (input.sha === undefined || deps.headSha().toLowerCase() === sha
      ? deps.headBranch()
      : undefined);
  // A detached HEAD reports the literal `HEAD`, which names no branch.
  const branch =
    branchSource === undefined || branchSource === '' || branchSource === 'HEAD'
      ? undefined
      : branchSource;

  try {
    const shaRuns = deps.fetchSha(sha);
    const branchRuns =
      shaRuns.length === 0 && branch !== undefined ? deps.fetchBranch(branch) : undefined;
    const age = shaRuns.length === 0 ? deps.pushAgeMs(sha, branch) : undefined;
    const outcome = classifyRuns({ sha, shaRuns, branchRuns, age });
    for (const line of formatRunsOutcome(outcome, { sha, branch })) log(line);
    process.exitCode = 0;
  } catch (error) {
    if (error instanceof GhApiError) {
      console.error(chalk.red(`gh:runs-for-sha: ${error.message}`));
      process.exitCode = 1;
      return;
    }
    throw error;
  }
}
